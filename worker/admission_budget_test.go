package worker

import (
	"context"
	"testing"
	"time"
)

// Simulate a scan that used up most of the scheduler's shared tick before
// Acquire returned. A second wakeup must reconcile, not reserve twice.
func TestChainDefersRegistrationAtEndOfTick(t *testing.T) {
	f, gate := newChain(t)
	f.cfg.Worker.InitiallyPaused = true
	w, err := Open(t.Context(), f.cfg, Ports{Tasks: f.remote, Delivery: gate})
	must(t, err)
	f.w = w
	_, err = w.Apply(Command{ID: "start", Actor: "local", Action: "resume"}, true, nil)
	must(t, err)
	w.provisioner.next = time.Time{}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	must(t, w.tick(ctx))
	if len(w.durable.Attempts) != 1 {
		t.Fatal("missing claim")
	}
	a := w.durable.Attempts[0]
	if !a.unstarted() || a.Stage != "claim" || w.Status().Reserved != 1 || len(w.supervisor.jobs) != 0 {
		t.Fatal("registration started without the chain read budget", a.Stage)
	}
	f.statuses(t, "running", "blocked")
	id := a.Claim.AttemptID
	w.provisioner.next = time.Time{}
	must(t, w.tick(t.Context()))
	if len(w.durable.Attempts) != 1 || a.Claim.AttemptID != id || a.Git.Commit != gate.initial || a.Stage != "running" || w.supervisor.jobs[id] == nil {
		t.Fatal("did not resume the same grant on the next tick")
	}
	f.until(t, "delivering")
	f.statuses(t, "running", "blocked")
}
