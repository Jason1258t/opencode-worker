package worker

import (
	"context"
	"reflect"
	"time"

	st "forge.local/contracts/storage/v1"
	t "forge.local/contracts/taskservice/v1"
	"forge.local/worker/internal/runner"
)

type unstartedRecovery interface {
	FailUnstarted(context.Context, t.Write, t.Claim) (t.Task, error)
}

// A claim can be interrupted before registration, e.g. if reading the
// project times out. Never infer absence of a process from lease expiry.
// The durable pre-allocation checkpoint must still be intact.
func (a *attempt) unstarted() bool {
	g := a.Git
	// A fixed profile already has a commit at reservation. A chain pins its
	// base only after allocating the workspace. Reject any other shape.
	if g == nil || !((g.Chain && g.Commit == "") || (!g.Chain && gitOID.MatchString(g.Commit))) {
		return false
	}
	return (a.Stage == "claim" || a.Stage == "interrupted") &&
		a.Started.IsZero() && a.Due.IsZero() && a.Ended.IsZero() && a.Workspace == "" &&
		a.ReportID == "" && a.SessionID == "" && a.Outcome == (t.Outcome{}) &&
		g.BaseID == "" && g.Fence == "" && g.PreliminaryID == "" && len(g.Receipts) == 0 &&
		g.Result == (runner.Result{})
}

func (a *attempt) recoverUnstarted(ctx context.Context, w *Worker) error {
	svc, ok := w.provisioner.execution.(unstartedRecovery)
	if !ok || !a.unstarted() || time.Now().Before(a.NextCheck) || a.Rechecks >= 8 {
		return nil
	}
	c := a.Claim
	lookup := func() (t.Resolution, error) {
		return w.provisioner.execution.Lookup(ctx, c.Key, c.Generation, c.AttemptID)
	}
	r, err := lookup()
	if err != nil {
		return a.hold(w)
	}
	if r.Status == "absent" {
		a.Stage = "absent"
		return w.save()
	}
	if r.Status == "active" {
		if r.Grant == nil || r.Grant.Claim != c {
			return a.hold(w)
		}
		a.NextCheck = r.Grant.ValidUntil
		return nil
	}
	outcome := t.Outcome{Status: "failed", ReportID: "r" + c.AttemptID}
	confirmed := func() bool { return r.Status == "finished" && r.Outcome != nil && *r.Outcome == outcome }
	if r.Status != "unknown" && !confirmed() {
		return a.hold(w)
	}
	report := st.Report{ProjectID: c.ProjectID, AttemptID: c.AttemptID, ReportID: outcome.ReportID, Verification: "blocked", Summary: "Grant expired before workspace allocation. Contractor was not started."}
	// A lost Save or TaskService reply is resolved using the same IDs.
	_ = w.ports.Reports.Save(ctx, report)
	saved, err := w.ports.Reports.Get(ctx, c.ProjectID, report.ReportID)
	if err != nil || !reflect.DeepEqual(report, saved) {
		return a.hold(w)
	}
	if !confirmed() {
		_, _ = svc.FailUnstarted(ctx, a.write("unstarted"), c)
		r, err = lookup()
		if err != nil || !confirmed() {
			return a.hold(w)
		}
	}
	a.Outcome = outcome
	a.ReportID = outcome.ReportID
	a.Ended = time.Now().UTC()
	return a.close(w)
}
