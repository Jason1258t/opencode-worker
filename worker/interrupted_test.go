package worker

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/internal/runner"
	"forge.local/worker/tasksqlite"
)

type crashGate struct {
	testGate
	found bool
}

func (g *crashGate) HasAttempt(context.Context, string, string) (bool, error) {
	return g.found, nil
}

type interruptedReplyLost struct {
	*tasksqlite.Store
	writes  int
	offline bool
}

func (s *interruptedReplyLost) FailInterrupted(ctx context.Context, w ts.Write, c ts.Claim, fence string) (ts.Task, error) {
	s.writes++
	_, err := s.Store.FailInterrupted(ctx, w, c, fence)
	if err != nil {
		return ts.Task{}, err
	}
	s.offline = true
	return ts.Task{}, ts.ErrUnknown
}

func (s *interruptedReplyLost) InterruptedOutcome(ctx context.Context, c ts.Claim, fence string) (*ts.Outcome, error) {
	if s.offline {
		return nil, ts.ErrUnavailable
	}
	return s.Store.InterruptedOutcome(ctx, c, fence)
}

// Lose the failure response and its immediate readback. The next daemon
// must inspect the same decision and never send a second write.
func TestInterruptedSQLiteLostReply(t *testing.T) {
	for _, guarded := range []bool{false, true} {
		t.Run(map[bool]string{false: "legacy", true: "before-permit"}[guarded], func(t *testing.T) { checkInterruptedSQLiteLostReply(t, guarded) })
	}
}

func checkInterruptedSQLiteLostReply(t *testing.T, guarded bool) {
	ctx, dir := t.Context(), newProjectDir(t)
	p, _ := makeProject(t, dir, "alpha")
	must(t, os.WriteFile(filepath.Join(dir, "alpha", "READY"), []byte("v1\n"), 0600))
	path := filepath.Join(t.TempDir(), "worker.yaml")
	must(t, config.Init(path))
	cfg, err := config.Load(path)
	must(t, err)
	must(t, os.MkdirAll(filepath.Dir(cfg.Tasks.Path), 0700))
	db, err := tasksqlite.Open(cfg.Tasks.Path)
	must(t, err)
	defer db.Close()
	write := func(key string) ts.Write { return ts.Write{ActorID: cfg.Worker.ID, IdempotencyKey: key} }
	_, err = db.RegisterProject(ctx, write("register"), p.ProjectID, p.Repository)
	must(t, err)
	card, err := db.Create(ctx, write("create"), p.ProjectID, ts.Fields{Title: "parent"})
	must(t, err)
	card, err = db.Enqueue(ctx, write("queue"), card.Key, card.Revision)
	must(t, err)
	c := ts.Claim{Key: card.Key, WorkerID: cfg.Worker.ID, AttemptID: "a1", Generation: card.Generation, ExpectedRevision: card.Revision}
	g, err := db.Acquire(ctx, write("acquire"), c)
	must(t, err)
	adapter := &interruptedReplyLost{Store: db.ForWorker(c.WorkerID)}
	gate := &crashGate{testGate: testGate{id: "gate"}}
	open := func() *Worker {
		w, err := Open(ctx, cfg, Ports{Tasks: db})
		must(t, err)
		w.provisioner.execution = adapter
		w.supervisor.contractor = &p
		w.ports.Delivery = gate
		return w
	}
	w := open()
	defer func() { w.Close() }()
	b, ok := w.project(ctx, p.ProjectID)
	if !ok {
		t.Fatal("missing project")
	}
	a := w.supervisor.reserve(w, card, b)
	a.Claim = c
	a.Started = time.Now().UTC()
	a.Due = a.Started.Add(time.Minute)
	a.Stage, a.Status = "interrupted", "unknown"
	a.Git.Fence = g.Fence
	a.SessionID = a.sessionID()
	must(t, a.allocate(w))
	must(t, a.prepare(ctx, w))
	w.durable.Attempts = []*attempt{a}
	w.durable.Paused = true
	must(t, w.save())
	inspect := Request{Version: 1, Op: "attempt inspect", WorkerID: c.WorkerID, Args: []string{c.AttemptID}}
	refuse := func(q Request, want error) {
		t.Helper()
		if _, err := w.Local(ctx, q); !errors.Is(err, want) {
			t.Fatalf("expected %v, got %v", want, err)
		}
		if w.Status().Reserved != 1 || a.Status != "unknown" {
			t.Fatal("released unresolved attempt")
		}
	}
	refuse(inspect, ErrBusy)
	_, err = w.state.Exec("INSERT INTO process_group VALUES(?,0)", c.AttemptID)
	must(t, err)
	refuse(inspect, ErrBusy)
	_, err = w.state.Exec("UPDATE process_group SET pgid=?", runner.Preparing)
	must(t, err)
	refuse(inspect, ErrBusy)
	if guarded {
		a.Git.Guard, err = runner.NewGuard(a.Workspace)
		must(t, err)
		a.Stage, a.Status = "running", "running"
		must(t, w.save())
		w.Close()
		w = open()
		a = w.durable.Attempts[0]
		if a.Stage != "interrupted" || a.Status != "unknown" || w.Status().Reserved != 1 || len(w.supervisor.jobs) != 0 {
			t.Fatal("lost reservation or replayed launch after restart")
		}
	} else {
		_, err = w.state.Exec("UPDATE process_group SET pgid=2147483647")
		must(t, err)
	}
	refuse(inspect, ts.ErrState)
	g.ValidUntil = time.Now().Add(-time.Minute)
	data, err := json.Marshal(g)
	must(t, err)
	fixture, err := sql.Open("sqlite", cfg.Tasks.Path)
	must(t, err)
	_, err = fixture.Exec("UPDATE grants SET data=? WHERE attempt=?", data, c.AttemptID)
	must(t, err)
	must(t, fixture.Close())
	a.Git.Fence = "wrong"
	refuse(inspect, ts.ErrState)
	a.Git.Fence = g.Fence
	if _, err := adapter.Store.FailInterrupted(ctx, write("wrong"), c, "wrong"); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	if _, err := db.ForWorker("foreign").FailInterrupted(ctx, write("foreign"), c, g.Fence); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	a.Git.Receipts = []st.Receipt{{Status: "unknown"}}
	refuse(inspect, ts.ErrState)
	a.Git.Receipts = nil
	a.Git.PreliminaryID = "ra1"
	refuse(inspect, ts.ErrState)
	a.Git.PreliminaryID = ""
	a.Git.Result.SHA256 = "possible-package"
	refuse(inspect, ts.ErrState)
	a.Git.Result.SHA256 = ""
	gate.found = true
	refuse(inspect, ts.ErrUnknown)
	gate.found = false
	snap, err := w.Local(ctx, inspect)
	must(t, err)
	if guarded {
		if snap.(Object)["launchState"] != "before-permit" || snap.(Object)["processGroup"] != nil {
			t.Fatal("not a real process group", snap)
		}
	}
	resolve := inspect
	resolve.Op = "attempt resolve"
	resolve.Key = snap.(Object)["proof"].(string)
	resolve.Stopped = true
	refuse(resolve, ErrForbidden)
	resolve.EffectsChecked = true
	w.durable.Paused = false
	refuse(resolve, ErrForbidden)
	w.durable.Paused = true
	refuse(resolve, ts.ErrUnknown)
	if adapter.writes != 1 || !adapter.offline {
		t.Fatal("missing lost response")
	}
	w.Close()
	adapter.offline = false
	w = open()
	a = w.durable.Attempts[0]
	if w.Status().Reserved != 1 || a.Recovery == nil || !w.Status().Paused {
		t.Fatal("lost intent")
	}
	for range 2 {
		_, err = w.Local(ctx, resolve)
		must(t, err)
	}
	if w.Status().Reserved != 0 || a.Status != "failed" || a.ReportID != resolve.Key || adapter.writes != 1 {
		t.Fatal("duplicate or unconfirmed resolution")
	}
}
