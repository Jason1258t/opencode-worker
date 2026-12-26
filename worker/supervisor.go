package worker

import (
	"context"
	"crypto/rand"
	"errors"
	"time"

	t "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/internal/runner"
)

// Supervisor owns slot reservations and live process handles.
type Supervisor struct {
	projectsDir string
	contractor  *runner.Profile
	jobs        map[string]*process
	deliveries  map[string]*deliveryWait
	limit       int
	demo        *config.Demo
}

func (s *Supervisor) enabled() bool {
	return s.contractor != nil || s.projectsDir != "" || s.demo != nil
}

type attempt struct {
	Recovery                                       *interruptionReview
	Git                                            *gitJob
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
func (s *Supervisor) reserve(w *Worker, v t.Task, binding projectBinding) *attempt {
	var prev string
	for _, a := range w.durable.Attempts {
		// One active chain per project, including recovery and uncertain Finish.
		if a.Claim.ProjectID == v.ProjectID && a.Stage != "closed" && a.Stage != "absent" &&
			(chainEnabled(binding.gate) || a.Git != nil && a.Git.Chain) {
			return nil
		}
		if a.Claim.Key == v.Key && a.Stage != "absent" {
			if a.Claim.Generation == v.Generation {
				return nil
			}
			prev = a.Claim.AttemptID
		}
	}
	a := &attempt{Claim: t.Claim{Key: v.Key, WorkerID: w.cfg.Worker.ID, Generation: v.Generation, ExpectedRevision: v.Revision, AttemptID: "a" + rand.Text()}, Stage: "claim", Status: "preparing", PreviousID: prev}
	if p := binding.contractor; p != nil {
		a.Git = &gitJob{ProfileID: p.Digest(), Commit: p.Commit, Isolation: p.Isolation}
		if gate := binding.gate; gate != nil {
			a.Git.DeliveryID = gate.Identity()
			a.Git.Chain = chainEnabled(gate)
			if a.Git.Chain {
				a.Git.Commit = "" // selected only under a live grant
			}
			if a.Git.DeliveryID == "" {
				return nil
			}
		}
		a.BudgetMS = p.TimeoutMS
	} else {
		if s.demo == nil {
			return nil
		}
		a.BudgetMS, a.Fail, a.UnknownDelivery = s.demo.DurationMS, s.demo.Fail, s.demo.UnknownDelivery
	}
	return a
}
func (a *attempt) hold(w *Worker) error {
	a.Status = "unknown"
	a.Rechecks++
	a.NextCheck = time.Now().Add(time.Second << min(a.Rechecks, 5))
	return w.save()
}
func (s *Supervisor) advance(ctx context.Context, w *Worker, a *attempt) error {
	if (a.Stage == "interrupted" || a.Stage == "closing-review") && a.requiresDelivery() && a.Git.PreliminaryID != "" {
		return a.recoverClosedReview(ctx, w)
	}
	if a.Stage == "interrupted" {
		return a.recoverUnstarted(ctx, w)
	}
	if a.Git != nil && a.Stage == "running" {
		return s.poll(w, a)
	}
	if a.Stage == "delivering" && s.deliveries[a.Claim.AttemptID] != nil {
		return s.pollDelivery(ctx, w, a)
	}
	// A missing demo grant forbids any new synthetic result. Reconcile
	// uncertain Acquire and Finish replies before holding the reservation.
	revokedDemo := a.Git == nil && s.demo == nil
	if revokedDemo && a.Stage != "finishing" && a.Stage != "claim" {
		return a.interrupt(w)
	}
	var binding projectBinding
	if a.Git != nil && a.Stage != "finishing" {
		var ok bool
		binding, ok = a.binding(ctx, w)
		if !ok {
			if ctx.Err() != nil && a.unstarted() {
				return a.hold(w)
			}
			if a.Git.DeliveryID != "" || s.projectsDir != "" || a.unstarted() {
				return a.interrupt(w)
			}
			if a.Status != "unknown" {
				a.Status = "unknown"
				return w.save()
			}
			return nil
		}
	}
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
	if r.Status == "unknown" && (a.unstarted() || a.beforeChainBase()) {
		return a.interrupt(w)
	}
	if r.Status == "absent" && a.Stage == "claim" {
		a.Stage = "absent"
		return w.save()
	}
	if a.Stage == "finishing" && r.Status == "finished" && r.Outcome != nil && *r.Outcome == a.Outcome {
		return a.close(w)
	}
	if revokedDemo {
		return a.interrupt(w)
	}
	if r.Status != "active" || r.Grant == nil || r.Grant.Claim != c || !r.Grant.ValidUntil.After(time.Now()) {
		return a.hold(w)
	}
	if a.Git != nil && a.Git.Fence != "" && a.Git.Fence != r.Grant.Fence {
		return a.hold(w)
	}
	if a.Stage == "finishing" {
		// Finish is idempotent and Lookup has proved the same grant is still active.
		return a.finish(ctx, w, *r.Grant)
	}
	if a.requiresDelivery() {
		if a.Git.Fence == "" || a.Git.Result.SHA256 == "" || !time.Now().Before(a.Due) {
			return a.interrupt(w)
		}
		if !a.Git.matchesBase(binding.contractor.Commit) {
			return a.interrupt(w)
		}
		if a.Git.Chain && a.Stage != "verifying" && !a.matchesPreliminary(ctx, w) {
			return a.hold(w)
		}
		if a.Stage == "delivering" {
			s.startDelivery(w, a, *r.Grant, binding.gate)
			return nil
		}
	}
	resuming := a.Stage == "registering"
	if a.Stage == "claim" {
		if w.durable.Paused || !s.enabled() {
			return nil
		}
		a.Started = time.Now().UTC()
		a.Due = a.Started.Add(time.Duration(a.BudgetMS) * time.Millisecond)
		if a.Git == nil && !r.Grant.ValidUntil.After(a.Due) {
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
		if a.Git != nil && w.durable.Paused {
			return nil
		}
		var profile runner.Profile
		if a.Git != nil {
			// A persisted retry may only resume a read. Never cross a
			// conflicting launch boundary even if the grant is still valid.
			if resuming && !a.noProcess(ctx, w) {
				return a.interrupt(w)
			}
			if a.Git.Chain && a.Git.BaseID == "" {
				if !a.beforeChainBase() || r.Grant.Fence == "" || time.Until(r.Grant.ValidUntil) <= 5*time.Second ||
					!time.Now().Before(a.Due) || resuming && !a.proveBeforeBase(ctx, w, nil) {
					return a.interrupt(w)
				}
			}
			profile, e = a.executionProfile(ctx, binding)
			if e != nil {
				// Only NextBase timed out, before any session or base was
				// recorded. Persist the backoff and recheck the grant on
				// the next tick. Never retry a rejected or changed base.
				if errors.Is(e, context.DeadlineExceeded) && a.beforeChainBase() && a.Rechecks < 2 {
					return a.hold(w)
				}
				return a.interrupt(w)
			}
			if a.Git.Chain && a.Git.BaseID == "" {
				if r.Grant.Fence == "" || time.Until(r.Grant.ValidUntil) <= 5*time.Second || !time.Now().Before(a.Due) {
					return a.interrupt(w)
				}
				// Pin both the actual source and grant before writing session history.
				a.Git.Commit, a.Git.BaseID, a.Git.Fence = profile.Commit, profile.Digest(), r.Grant.Fence
				if e = w.save(); e != nil {
					return e
				}
			}
		}
		if e = a.prepare(ctx, w); e != nil {
			return a.hold(w)
		}
		a.SessionID = a.sessionID()
		if a.Git != nil {
			return s.launch(ctx, w, a, *r.Grant, profile)
		}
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
	if a.Git != nil {
		e = a.publishGit(ctx, w)
	} else {
		e = a.publish(ctx, w)
	}
	if e != nil {
		return a.hold(w)
	}
	a.ReportID = a.Outcome.ReportID
	a.Status = "delivering"
	if a.requiresDelivery() && a.Stage == "verifying" {
		a.Git.PreliminaryID = a.ReportID
		a.Stage = "delivering"
		return w.save()
	}
	a.Stage = "finishing"
	if e = w.save(); e != nil {
		return e
	}
	return a.finish(ctx, w, *r.Grant)
}
func (a *attempt) finish(ctx context.Context, w *Worker, g t.Grant) error {
	if a.Git == nil && w.supervisor.demo == nil {
		return a.interrupt(w)
	}
	if a.Git != nil {
		binding, ok := a.binding(ctx, w)
		if !ok || !a.Git.matchesBase(binding.contractor.Commit) {
			return a.interrupt(w)
		}
	}
	if a.requiresDelivery() {
		if a.Git.Fence == "" || a.Git.Result.SHA256 == "" || a.Git.Chain && !a.matchesPreliminary(ctx, w) {
			return a.hold(w)
		}
		if !time.Now().Before(a.Due) || !g.ValidUntil.After(time.Now()) ||
			!confirmed(a.Claim.AttemptID, a.Git.Receipts) || a.ReportID == a.Git.PreliminaryID {
			return a.interrupt(w)
		}
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, a.Due)
		defer cancel()
	}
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
	if a.Git != nil {
		if a.Status == "completed" && !a.UnknownDelivery && a.Git.Result.SHA256 != "" {
			runner.Cleanup(a.Workspace, a.Claim.AttemptID, a.Git.Result.Seal)
		}
	} else if !a.UnknownDelivery {
		a.cleanup()
	}
	return nil
}
