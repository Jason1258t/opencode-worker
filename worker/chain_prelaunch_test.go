package worker

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/internal/runner"
	"forge.local/worker/tasksqlite"
)

type baseReadGate struct {
	*testChain
	reads   atomic.Int32
	timeout int32
	wait    bool
	found   bool
	err     error
}

func (g *baseReadGate) NextBase(ctx context.Context, project, commit string) (string, string, error) {
	if g.reads.Add(1) <= g.timeout {
		if g.wait {
			<-ctx.Done()
			return "", "", ctx.Err()
		}
		return "", "", context.DeadlineExceeded
	}
	return g.testChain.NextBase(ctx, project, commit)
}

func (g *baseReadGate) HasAttempt(context.Context, string, string) (bool, error) {
	return g.found, g.err
}

func TestChainBaseReadTimeoutResumesSameReservation(t *testing.T) {
	f, chain := newChain(t)
	gate := &baseReadGate{testChain: chain, timeout: 1, wait: true}
	a := f.open(t, gate)
	if a.Stage != "registering" || !a.beforeChainBase() || a.Rechecks != 1 || a.NextCheck.IsZero() {
		t.Fatal("expected a durable pre-launch retry")
	}
	c, due, dir := a.Claim, a.Due, a.Workspace
	_, err := f.w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
	must(t, err)
	a = f.open(t, gate)
	a.NextCheck = time.Time{}
	must(t, f.w.tick(t.Context()))
	if gate.reads.Load() != 1 || f.w.Status().Reserved != 1 || !a.beforeChainBase() {
		t.Fatal("read resumed while paused")
	}
	_, err = f.w.Apply(Command{ID: "resume", Actor: "local", Action: "resume"}, true, nil)
	must(t, err)
	f.until(t, "delivering")
	if gate.reads.Load() != 3 || a.Claim != c || !a.Due.Equal(due) || a.Workspace != dir ||
		a.Git.Commit != gate.initial || a.SessionID != a.sessionID() || len(f.w.durable.Attempts) != 1 {
		t.Fatal("expected one retry and a single post-checkout confirmation on the original claim")
	}
}

type lostPrelaunch struct {
	*tasksqlite.Store
	writes int
	lost   bool
}

func (db *lostPrelaunch) FailUnstarted(ctx context.Context, write ts.Write, claim ts.Claim) (ts.Task, error) {
	db.writes++
	_, err := db.Store.FailUnstarted(ctx, write, claim)
	if err != nil {
		return ts.Task{}, err
	}
	db.lost = true
	return ts.Task{}, ts.ErrUnknown
}

func (db *lostPrelaunch) Lookup(ctx context.Context, k ts.Key, generation uint64, attempt string) (ts.Resolution, error) {
	if db.lost {
		return ts.Resolution{}, ts.ErrUnavailable
	}
	return db.Store.Lookup(ctx, k, generation, attempt)
}

func expireChainFixture(t *testing.T, f *deliveryFixture, c ts.Claim) {
	t.Helper()
	res, err := f.remote.Lookup(t.Context(), c.Key, c.Generation, c.AttemptID)
	must(t, err)
	if res.Grant == nil || res.Grant.Claim != c {
		t.Fatal("missing active grant")
	}
	res.Grant.ValidUntil = time.Now().Add(-time.Minute)
	body, err := json.Marshal(res.Grant)
	must(t, err)
	db, err := sql.Open("sqlite", filepath.Join(filepath.Dir(f.cfg.Worker.DataDir), "tasks"))
	must(t, err)
	defer db.Close()
	_, err = db.Exec("UPDATE grants SET data=? WHERE attempt=?", body, c.AttemptID)
	must(t, err)
}

func TestChainPrelaunchExpiryAfterRestart(t *testing.T) {
	for _, stage := range []string{"registering", "interrupted"} {
		t.Run(stage, func(t *testing.T) {
			f, chain := newChain(t)
			gate := &baseReadGate{testChain: chain, timeout: 99}
			a := f.open(t, gate)
			ctx := t.Context()
			if stage == "interrupted" {
				for range 2 {
					a.NextCheck = time.Time{}
					must(t, f.w.tick(ctx))
				}
				if gate.reads.Load() != 3 || a.Rechecks != 2 {
					t.Fatal("unexpected number of base retries")
				}
			}
			if a.Stage != stage || !a.beforeChainBase() || !a.proveBeforeBase(ctx, f.w, nil) {
				t.Fatal("checkpoint no longer proves pre-launch", a.Stage)
			}
			// Before the retry fix a timeout produced interrupted/unknown
			// directly, without incrementing Rechecks (4174358).
			a.Rechecks, a.NextCheck = 0, time.Time{}
			must(t, f.w.save())
			c, reads := a.Claim, gate.reads.Load()
			_, err := f.w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
			must(t, err)
			a = f.open(t, gate)
			if f.w.Status().Reserved != 1 || a.Stage != stage || gate.reads.Load() != reads {
				t.Fatal("replayed or released a live reservation")
			}
			f.w.Close()
			f.w = nil
			expireChainFixture(t, f, c)
			port := &lostPrelaunch{Store: f.remote.TaskService.(*tasksqlite.Store)}
			open := func() *attempt {
				if f.w != nil {
					f.w.Close()
				}
				f.w, err = Open(ctx, f.cfg, Ports{Tasks: port, Delivery: gate})
				must(t, err)
				return f.w.durable.Attempts[0]
			}
			a = open()
			must(t, f.w.tick(ctx))
			if port.writes != 1 || !port.lost || a.Stage != "interrupted" || f.w.Status().Reserved != 1 {
				t.Fatal("expected lost reply to keep reservation", port.writes, a.Stage)
			}
			f.statuses(t, "failed", "blocked")
			port.lost = false
			a.NextCheck = time.Time{}
			must(t, f.w.save())
			for range 2 {
				a = open()
				if a.Stage != "closed" || a.Status != "failed" || a.Claim != c || a.SessionID != "" ||
					a.ReportID != "r"+c.AttemptID || !f.w.Status().Paused || f.w.Status().Reserved != 0 ||
					gate.reads.Load() != reads || port.writes != 1 || !a.emptyWorkspace(f.w) || !a.noProcess(ctx, f.w) {
					t.Fatal("unexpected effect after recovery", a.Stage, a.Status)
				}
				report, err := f.w.ports.Reports.Get(ctx, c.ProjectID, a.ReportID)
				must(t, err)
				if report.Verification != "blocked" || report.AttemptID != c.AttemptID || report.PackageID != "" {
					t.Fatal("wrong recovery report")
				}
				f.statuses(t, "failed", "blocked")
			}
		})
	}
}

func TestChainPrelaunchRejectsAmbiguousCheckpoint(t *testing.T) {
	f, chain := newChain(t)
	gate := &baseReadGate{testChain: chain, timeout: 1}
	a := f.open(t, gate)
	ctx, w := t.Context(), f.w
	if !a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("missing baseline")
	}
	for name, change := range map[string]func(*attempt){
		"guard":    func(a *attempt) { a.Git.Guard = &runner.Guard{} },
		"base":     func(a *attempt) { a.Git.BaseID = "base" },
		"fence":    func(a *attempt) { a.Git.Fence = "fence" },
		"fixed":    func(a *attempt) { a.Git.Chain = false; a.Git.Commit = gate.initial },
		"session":  func(a *attempt) { a.SessionID = a.sessionID() },
		"receipt":  func(a *attempt) { a.Git.Receipts = []st.Receipt{{Kind: "merge"}} },
		"progress": func(a *attempt) { a.Git.Progress.Stop = "process" },
		"outcome":  func(a *attempt) { a.Outcome.Status = "failed" },
		"result":   func(a *attempt) { a.Git.Result.Tree = gate.initial },
		"worker":   func(a *attempt) { a.Claim.WorkerID = "other" },
		"profile":  func(a *attempt) { a.Git.ProfileID = "replacement" },
		"delivery": func(a *attempt) { a.Git.DeliveryID = "replacement" },
		"due":      func(a *attempt) { a.Due = a.Due.Add(time.Second) },
		"path":     func(a *attempt) { a.Workspace = filepath.Dir(a.Workspace) },
	} {
		saved, g := *a, *a.Git
		change(a)
		if a.proveBeforeBase(ctx, w, nil) {
			t.Fatalf("accepted %s", name)
		}
		*a, *a.Git = saved, g
	}
	gate.err = ts.ErrUnavailable
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("unreadable journal")
	}
	gate.err, gate.found = nil, true
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("existing delivery intent")
	}
	gate.found = false
	authority := w.durable.Authority
	w.durable.Authority = "replacement"
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("foreign authority")
	}
	w.durable.Authority = authority
	w.durable.Attempts = append(w.durable.Attempts, &attempt{Claim: ts.Claim{Key: a.Claim.Key}})
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("duplicate reservation")
	}
	w.durable.Attempts = w.durable.Attempts[:1]
	dir := a.Workspace
	a.Workspace += "1"
	must(t, os.Symlink(dir, a.Workspace))
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("symlinked workspace")
	}
	a.Workspace = dir
	marker := filepath.Join(a.Workspace, ".hidden")
	must(t, os.WriteFile(marker, []byte("effect"), 0600))
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("nonempty workspace")
	}
	must(t, os.Remove(marker))
	must(t, w.ports.Sessions.Register(ctx, st.Session{ProjectID: a.Claim.ProjectID, WorkerID: a.Claim.WorkerID, AttemptID: a.Claim.AttemptID, SessionID: a.sessionID()}))
	if a.proveBeforeBase(ctx, w, nil) {
		t.Fatal("external session exists")
	}
	a.NextCheck = time.Time{}
	must(t, w.tick(ctx))
	if a.Stage != "interrupted" || gate.reads.Load() != 1 || w.Status().Reserved != 1 {
		t.Fatal("resumed despite a session")
	}
}

func TestChainPrelaunchProcessJournalBlocksRecovery(t *testing.T) {
	f, chain := newChain(t)
	gate := &baseReadGate{testChain: chain, timeout: 1}
	a := f.open(t, gate)
	ctx := t.Context()
	_, err := f.w.state.Exec("INSERT INTO process_group VALUES(?,?)", a.Claim.AttemptID, runner.Preparing)
	must(t, err)
	a.NextCheck = time.Time{}
	must(t, f.w.tick(ctx))
	expireChainFixture(t, f, a.Claim)
	port := &lostPrelaunch{Store: f.remote.TaskService.(*tasksqlite.Store)}
	f.w.provisioner.execution = port
	must(t, f.w.tick(ctx))
	if a.Stage != "interrupted" || f.w.Status().Reserved != 1 || gate.reads.Load() != 1 || port.writes != 0 {
		t.Fatal("ignored process journal")
	}
	f.statuses(t, "running", "blocked")
}
