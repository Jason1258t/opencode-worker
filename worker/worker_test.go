package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/localstore"
	"forge.local/worker/tasksqlite"
)

type lostReply struct {
	ts.TaskService
	calls int
}

func (d *lostReply) Finish(ctx context.Context, w ts.Write, g ts.Grant, o ts.Outcome) (ts.Task, error) {
	d.calls++
	v, e := d.TaskService.Finish(ctx, w, g, o)
	if e == nil {
		return ts.Task{}, ts.ErrUnknown
	}
	return v, e
}
func must(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}
func demoFixture(t *testing.T, dir string) config.Config {
	t.Helper()
	t.Setenv("FS_PROJECTS_DIR", "")
	path := filepath.Join(dir, "worker.yaml")
	must(t, config.Init(path))
	data, e := os.ReadFile(path)
	must(t, e)
	must(t, os.WriteFile(path, []byte(strings.Replace(string(data), "modules: []", "modules: [{id: demo, enabled: true, configFile: demo.yaml}]", 1)), 0600))
	must(t, os.WriteFile(filepath.Join(dir, "demo.yaml"), []byte("version: 1\ndurationMs: 200\nunknownDelivery: true\n"), 0600))
	c, e := config.Load(path)
	must(t, e)
	return c
}

func TestRecoveryAfterCommit(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	c := demoFixture(t, dir)
	db, e := tasksqlite.Open(filepath.Join(dir, "shared.db"))
	must(t, e)
	defer db.Close()
	remote := &lostReply{TaskService: db.ForWorker("home")}
	write := func(k string) ts.Write { return ts.Write{ActorID: "editor", IdempotencyKey: k} }
	for _, p := range []string{"p", "q"} {
		_, e = db.RegisterProject(ctx, write("init"+p), p, dir)
		must(t, e)
		v, e := db.Create(ctx, write("new"+p), p, ts.Fields{Title: "test"})
		must(t, e)
		_, e = db.Enqueue(ctx, write("queue"+p), v.Key, 1)
		must(t, e)
	}
	open := func() *Worker { w, e := Open(ctx, c, Ports{Tasks: remote}); must(t, e); return w }
	w := open()
	if w.Status().Active != 2 || w.durable.Attempts[0].Workspace == w.durable.Attempts[1].Workspace {
		t.Fatal("missing isolation")
	}
	first := *w.durable.Attempts[0]
	_, e = w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
	must(t, e)
	w.Close()
	w = open()
	if !w.Status().Paused || w.durable.Attempts[0].Due != first.Due || w.durable.Attempts[0].Workspace != first.Workspace {
		t.Fatal("changed budget or workspace")
	}
	// Both attempts must be due. Under load the second start may lag
	// the first by more than a fixed scheduling allowance.
	for _, a := range w.durable.Attempts {
		time.Sleep(time.Until(a.Due))
	}
	must(t, w.tick(ctx))
	if remote.calls != 2 || w.durable.Attempts[0].Status != "unknown" {
		t.Fatal(remote.calls)
	}
	w.Close()
	w = open()
	defer w.Close()
	for _, a := range w.durable.Attempts {
		a.NextCheck = time.Time{}
	}
	must(t, w.tick(ctx))
	if remote.calls != 2 || len(w.durable.Attempts) != 2 || w.Status().Active != 0 || !w.Status().Paused {
		t.Fatal("duplicate effect or leaked reservation")
	}
	for _, a := range w.durable.Attempts {
		if a.Status != "completed" {
			t.Fatal(a.Status)
		}
		r, e := w.ports.Reports.Get(ctx, a.Claim.ProjectID, a.ReportID)
		must(t, e)
		if r.Receipts[1].Status != "unknown" || r.Receipts[0].Status != "confirmed" {
			t.Fatal(r)
		}
		if _, e = os.Stat(a.Workspace); e != nil {
			t.Fatal("cleaned unresolved delivery")
		}
	}
}
func TestAuthorityChange(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "profile")
	must(t, config.Init(path))
	c, e := config.Load(path)
	must(t, e)
	w, e := Open(ctx, c, Ports{})
	must(t, e)
	w.Close()
	c.Tasks.Path += ".new"
	if _, e = Open(ctx, c, Ports{}); !errors.Is(e, ErrConfig) {
		t.Fatal(e)
	}
}

type lostSession struct {
	st.SessionStorage
	calls int
}

func (s *lostSession) Register(ctx context.Context, session st.Session) error {
	s.calls++
	if e := s.SessionStorage.Register(ctx, session); e != nil {
		return e
	}
	return ts.ErrUnknown
}
func TestRegistrationReplyLost(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	c := demoFixture(t, dir)
	db, e := tasksqlite.Open(filepath.Join(dir, "tasks"))
	must(t, e)
	defer db.Close()
	h, e := localstore.Open(filepath.Join(dir, "history"))
	must(t, e)
	defer h.Close()
	sessions := &lostSession{SessionStorage: h}
	ports := Ports{Tasks: db, Logs: h, Sessions: sessions, Reports: h}
	_, e = db.RegisterProject(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "p"}, "p", dir)
	must(t, e)
	task, e := db.Create(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "t"}, "p", ts.Fields{Title: "test"})
	must(t, e)
	_, e = db.Enqueue(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "q"}, task.Key, 1)
	must(t, e)
	w, e := Open(ctx, c, ports)
	must(t, e)
	before := *w.durable.Attempts[0]
	if before.Stage != "registering" || before.Status != "unknown" {
		t.Fatal(before)
	}
	w.Close()
	w, e = Open(ctx, c, ports)
	must(t, e)
	defer w.Close()
	a := w.durable.Attempts[0]
	a.NextCheck = time.Time{}
	must(t, w.tick(ctx))
	if sessions.calls != 1 || a.Stage != "running" || a.Workspace != before.Workspace || a.Due != before.Due || a.SessionID != before.sessionID() {
		t.Fatal("registration replayed", a)
	}
}

func TestLostProjectsDirectoryNeverAdmitsDemo(t *testing.T) {
	newProjectDir(t)
	f, _ := queuedDelivery(t)
	f.cfg.Modules = nil
	for _, dir := range []string{os.Getenv("FS_PROJECTS_DIR"), ""} {
		t.Setenv("FS_PROJECTS_DIR", dir)
		w, err := Open(t.Context(), f.cfg, Ports{Tasks: f.remote})
		must(t, err)
		state := w.Status()
		w.Close()
		f.statuses(t, "queued", "blocked")
		if state.Reserved != 0 || state.Queued != 1 || dir == "" && state.Reason != "contractor disabled" {
			t.Fatalf("unexpected state after restart: %+v", state)
		}
	}
}

func TestDemoRevokedAtRestart(t *testing.T) {
	for _, scenario := range []string{"disabled", "contractor", "before_finish", "lost_finish"} {
		t.Run(scenario, func(t *testing.T) {
			f, _ := queuedDelivery(t)
			real := f.cfg
			f.cfg.Modules = demoFixture(t, t.TempDir()).Modules
			a := f.open(t, nil)
			_, err := f.w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
			must(t, err)
			a.Due = time.Now().UTC().Add(-time.Second)
			must(t, f.w.save())
			if scenario == "lost_finish" {
				must(t, f.w.tick(t.Context()))
				if a.Stage != "finishing" || f.remote.calls != 1 {
					t.Fatal("expected a lost Finish response")
				}
				a.NextCheck = time.Time{}
				must(t, f.w.save())
			} else if scenario == "before_finish" {
				a.Stage = "finishing"
				a.Outcome = ts.Outcome{Status: "done", ReportID: "r" + a.Claim.AttemptID}
				must(t, f.w.save())
			}
			f.cfg = real
			if scenario == "disabled" {
				f.cfg.Modules = nil
			}
			a = f.open(t, nil)
			if scenario == "lost_finish" {
				if f.remote.calls != 1 || a.Stage != "closed" {
					t.Fatal("failed to reconcile already committed Finish")
				}
				f.statuses(t, "done", "queued")
				return
			}
			if a.Status != "unknown" || f.remote.calls != 0 || f.w.Status().Reserved != 1 {
				t.Fatalf("revoked demo advanced: %s, finish calls %d", a.Status, f.remote.calls)
			}
			f.statuses(t, "running", "blocked")
		})
	}
}
