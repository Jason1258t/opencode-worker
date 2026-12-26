package worker

import (
	"context"
	"crypto/rand"
	"time"

	t "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
)

// Supervisor owns bounded single-job slots. A demo slot is a checkpointed
// state machine in this process, never an OS process running project code.
type Supervisor struct {
	limit   int
	demo    config.Demo
	enabled bool
}
type attempt struct {
	Claim                                          t.Claim
	Stage, Status, SessionID, ReportID, PreviousID string
	Started, Due, Ended                            time.Time
	BudgetMS                                       int
	Cancel, Fail, UnknownDelivery                  bool
	Outcome                                        t.Outcome
	Workspace                                      string
	Rechecks                                       int
	NextCheck                                      time.Time
}

func (a *attempt) write(op string) t.Write {
	return t.Write{ActorID: a.Claim.WorkerID, IdempotencyKey: op + "-" + a.Claim.AttemptID}
}
func (s *Supervisor) reserved(list []*attempt) int {
	count := 0
	for _, a := range list {
		if a.Stage != "closed" && a.Stage != "absent" {
			count++
		}
	}
	return count
}
func (s *Supervisor) reserve(w *Worker, v t.Task) *attempt {
	var prev string
	for _, a := range w.durable.Attempts {
		if a.Claim.Key == v.Key && a.Stage != "absent" {
			if a.Claim.Generation == v.Generation {
				return nil
			}
			prev = a.Claim.AttemptID
		}
	}
	return &attempt{Claim: t.Claim{Key: v.Key, WorkerID: w.cfg.Worker.ID, Generation: v.Generation, ExpectedRevision: v.Revision, AttemptID: "a" + rand.Text()}, Stage: "claim", Status: "preparing", PreviousID: prev, BudgetMS: s.demo.DurationMS, Fail: s.demo.Fail, UnknownDelivery: s.demo.UnknownDelivery}
}
func (a *attempt) hold(w *Worker) error {
	a.Status = "unknown"
	a.Rechecks++
	a.NextCheck = time.Now().Add(time.Second << min(a.Rechecks, 5))
	return w.save()
}
func (s *Supervisor) advance(ctx context.Context, w *Worker, a *attempt) error {
	if a.Stage == "running" && !a.Cancel && time.Now().Before(a.Due) {
		return nil
	}
	if time.Now().Before(a.NextCheck) || a.Rechecks >= 8 {
		return nil
	}
	c := a.Claim
	r, e := w.provisioner.execution.Lookup(ctx, c.Key, c.Generation, c.AttemptID)
	if e != nil {
		return a.hold(w)
	}
	if r.Status == "absent" && a.Stage == "claim" {
		a.Stage = "absent"
		return w.save()
	}
	if r.Status == "finished" && r.Outcome != nil && *r.Outcome == a.Outcome {
		return a.close(w)
	}
	if r.Status != "active" || r.Grant == nil || r.Grant.Claim != c || !r.Grant.ValidUntil.After(time.Now()) {
		return a.hold(w)
	}
	if a.Stage == "finishing" {
		// Finish is idempotent and Lookup has proved the same grant is still active.
		return a.finish(ctx, w, *r.Grant)
	}
	if a.Stage == "claim" {
		if w.durable.Paused || !s.enabled {
			return nil
		}
		a.Started = time.Now().UTC()
		a.Due = a.Started.Add(time.Duration(a.BudgetMS) * time.Millisecond)
		if !r.Grant.ValidUntil.After(a.Due) {
			return a.hold(w)
		}
		if e = a.allocate(w); e != nil {
			return a.hold(w)
		}
		// Freeze time, identity and workspace before writing session history.
		a.Stage = "registering"
		if e = w.save(); e != nil {
			return e
		}
	}
	if a.Stage == "registering" {
		if e = a.prepare(ctx, w); e != nil {
			return a.hold(w)
		}
		a.SessionID = a.sessionID()
		a.Stage = "running"
		a.Status = "running"
		return w.save()
	}
	if a.Stage == "running" {
		a.Ended = time.Now().UTC()
		a.Outcome = t.Outcome{Status: "done", ReportID: "r" + c.AttemptID}
		if a.Fail {
			a.Outcome.Status = "failed"
		}
		if a.Cancel {
			a.Outcome.Status = "cancelled"
		}
		a.Stage = "verifying"
		a.Status = "verifying"
		if e = w.save(); e != nil {
			return e
		}
	}
	if e = a.publish(ctx, w); e != nil {
		return a.hold(w)
	}
	a.Stage = "finishing"
	a.ReportID = a.Outcome.ReportID
	a.Status = "delivering"
	if e = w.save(); e != nil {
		return e
	}
	return a.finish(ctx, w, *r.Grant)
}
func (a *attempt) finish(ctx context.Context, w *Worker, g t.Grant) error {
	_, e := w.provisioner.execution.Finish(ctx, a.write("finish"), g, a.Outcome)
	if e != nil {
		return a.hold(w)
	}
	return a.close(w)
}
func (a *attempt) close(w *Worker) error {
	a.Stage = "closed"
	w.provisioner.next = time.Time{}
	a.Status = a.Outcome.Status
	if a.Status == "done" {
		a.Status = "completed"
	}
	if e := w.save(); e != nil {
		return e
	}
	if !a.UnknownDelivery {
		a.cleanup()
	}
	return nil
}
