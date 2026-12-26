package worker

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/tasksqlite"
)

func TestRecoverUnstartedSQLiteAfterRestart(t *testing.T) {
	t.Run("chain", func(t *testing.T) { checkUnstarted(t, true) })
	t.Run("fixed", func(t *testing.T) { checkUnstarted(t, false) })
}
func checkUnstarted(t *testing.T, chain bool) {
	ctx, dir := t.Context(), t.TempDir()
	file := filepath.Join(dir, "worker.yaml")
	must(t, config.Init(file))
	cfg, err := config.Load(file)
	must(t, err)
	path := filepath.Join(dir, "tasks.db")
	db, err := tasksqlite.Open(path)
	must(t, err)
	defer db.Close()
	write := func(key string) ts.Write { return ts.Write{ActorID: cfg.Worker.ID, IdempotencyKey: key} }
	_, err = db.RegisterProject(ctx, write("project"), "p", dir)
	must(t, err)
	card, err := db.Create(ctx, write("card"), "p", ts.Fields{Title: "test"})
	must(t, err)
	card, err = db.Enqueue(ctx, write("queue"), card.Key, card.Revision)
	must(t, err)
	claim := ts.Claim{Key: card.Key, Generation: card.Generation, ExpectedRevision: card.Revision, AttemptID: "a1", WorkerID: cfg.Worker.ID}
	g, err := db.Acquire(ctx, write("claim"), claim)
	must(t, err)
	owner := db.ForWorker(claim.WorkerID)
	if _, err = owner.FailUnstarted(ctx, write("active"), claim); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	open := func() *Worker { w, e := Open(ctx, cfg, Ports{Tasks: db}); must(t, e); return w }
	w := open()
	a := &attempt{Claim: claim, Git: &gitJob{Chain: chain}, Stage: "interrupted", Status: "unknown"}
	if !chain {
		a.Git.Commit = "1234567890123456789012345678901234567890"
	}
	w.durable.Attempts = []*attempt{a}
	w.durable.Paused = true
	must(t, w.save())
	w.Close()
	// Expire only this fixture's grant without a minute-long timer.
	g.ValidUntil = time.Now().Add(-time.Minute)
	data, err := json.Marshal(g)
	must(t, err)
	fixture, err := sql.Open("sqlite", path)
	must(t, err)
	_, err = fixture.Exec("update grants set data=? where attempt=?", data, g.AttemptID)
	must(t, err)
	must(t, fixture.Close())
	other := claim
	other.ExpectedRevision++
	if _, err = owner.FailUnstarted(ctx, write("wrong"), other); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	if _, err = db.FailUnstarted(ctx, write("non-worker"), claim); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		w = open()
		got := w.durable.Attempts[0]
		if got.Status != "failed" || got.ReportID != "ra1" || got.SessionID != "" || !w.Status().Paused || w.Status().Reserved != 0 {
			t.Fatal(got)
		}
		v, e := db.Get(ctx, card.Key)
		must(t, e)
		if v.Status != "failed" || v.Revision != card.Revision+2 || v.Generation != card.Generation {
			t.Fatal(v)
		}
		report, e := w.ports.Reports.Get(ctx, "p", got.ReportID)
		must(t, e)
		if report.Verification != "blocked" || report.PackageID != "" {
			t.Fatal(report)
		}
		// Simulate process loss after TaskService committed and before local close.
		if i == 0 {
			w.durable.Attempts = []*attempt{a}
			must(t, w.save())
		}
		w.Close()
	}
}
func TestUnstartedRejectsPossibleEffects(t *testing.T) {
	for _, change := range []func(*attempt){
		func(a *attempt) { a.Git.Chain = false },
		func(a *attempt) { a.Git.Commit = "1234567890123456789012345678901234567890" },
		func(a *attempt) { a.Started = time.Now() }, func(a *attempt) { a.Workspace = "/work" },
		func(a *attempt) { a.SessionID = "session" }, func(a *attempt) { a.Git.Fence = "f" },
		func(a *attempt) { a.Git.Result.Reason = "lease_lost" }, func(a *attempt) { a.Stage = "running" },
	} {
		a := &attempt{Git: &gitJob{Chain: true}, Stage: "interrupted"}
		change(a)
		if a.unstarted() {
			t.Fatal("possible launch accepted")
		}
	}
}
