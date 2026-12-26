package worker

import (
	"context"
	"database/sql"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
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
		g.Guard == nil && g.Progress == (contractorProgress{}) && a.Recovery == nil && !a.UnknownDelivery &&
		g.Result == (runner.Result{})
}

// Chain reservations have pinned the base, commit and grant fence together
// before session registration since 21c8385, including versions predating
// process guards. An allocated fixed-base job has no such proof.
func (a *attempt) beforeChainBase() bool {
	g := a.Git
	return (a.Stage == "registering" && (a.Status == "preparing" || a.Status == "unknown") ||
		a.Stage == "interrupted" && a.Status == "unknown") &&
		g != nil && g.Chain && g.ProfileID != "" && g.DeliveryID != "" &&
		g.BaseID == "" && g.Commit == "" && g.Fence == "" && g.Guard == nil &&
		g.Result == (runner.Result{}) && g.Progress == (contractorProgress{}) &&
		g.PreliminaryID == "" && len(g.Receipts) == 0 &&
		a.Workspace != "" && !a.Started.IsZero() && a.BudgetMS > 0 &&
		a.Due.Equal(a.Started.Add(time.Duration(a.BudgetMS)*time.Millisecond)) && a.Ended.IsZero() &&
		a.SessionID == "" && a.ReportID == "" && a.Outcome == (t.Outcome{}) &&
		a.Recovery == nil && !a.Cancel && !a.Fail && !a.UnknownDelivery
}

func (a *attempt) noProcess(ctx context.Context, w *Worker) bool {
	id := a.Claim.AttemptID
	if a.Git.Guard != nil || w.supervisor.jobs[id] != nil || w.supervisor.deliveries[id] != nil {
		return false
	}
	var pgid int
	return w.state.QueryRowContext(ctx, "SELECT pgid FROM process_group WHERE attempt=?", id).Scan(&pgid) == sql.ErrNoRows
}

func (a *attempt) emptyWorkspace(w *Worker) bool {
	name, ok := strings.CutPrefix(filepath.Base(a.Workspace), "work-"+a.Claim.AttemptID+"-")
	if !ok || name == "" || strings.Trim(name, "0123456789") != "" ||
		filepath.Dir(a.Workspace) != w.cfg.Worker.DataDir || filepath.Clean(a.Workspace) != a.Workspace ||
		Private(a.Workspace, os.ModeDir) != nil {
		return false
	}
	fd, err := syscall.Open(a.Workspace, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return false
	}
	dir := os.NewFile(uintptr(fd), a.Workspace)
	defer dir.Close()
	_, err = dir.Readdirnames(1)
	return err == io.EOF
}

// Check the exclusive reservation and every independent action boundary.
// Only the exact blocked report may already exist after a lost write reply.
// Reads that cannot prove absence keep the reservation. No workspace cleanup.
func (a *attempt) proveBeforeBase(ctx context.Context, w *Worker, allowed *st.Report) bool {
	c := a.Claim
	if !a.beforeChainBase() || !operationID.MatchString(c.AttemptID) ||
		c.WorkerID != w.cfg.Worker.ID || c.WorkerID != w.durable.WorkerID ||
		!a.noProcess(ctx, w) || !a.emptyWorkspace(w) {
		return false
	}
	owned := false
	for _, other := range w.durable.Attempts {
		if other == a && !owned {
			owned = true
			continue
		}
		if other.Claim.AttemptID == c.AttemptID || other.Workspace == a.Workspace ||
			other.Claim.ProjectID == c.ProjectID && other.Stage != "closed" && other.Stage != "absent" {
			return false
		}
	}
	authority, err := w.ports.Tasks.AuthorityID(ctx)
	if !owned || err != nil || authority == "" || authority != w.durable.Authority {
		return false
	}
	b, ok := a.binding(ctx, w)
	if !ok || b.contractor.TimeoutMS != a.BudgetMS || b.contractor.Isolation != a.Git.Isolation {
		return false
	}
	journal, ok := b.gate.(attemptJournal)
	if !ok {
		return false
	}
	if found, err := journal.HasAttempt(ctx, c.ProjectID, c.AttemptID); err != nil || found {
		return false
	}
	if _, _, err := w.ports.Sessions.Tail(ctx, c.ProjectID, a.sessionID(), 1); !os.IsNotExist(err) {
		return false
	}
	if events, _, err := w.ports.Logs.Read(ctx, c.ProjectID, c.AttemptID, "", 1); err != nil || len(events) != 0 {
		return false
	}
	if _, err := w.ports.Blobs.Stat(ctx, c.ProjectID, "patch-"+c.AttemptID); !os.IsNotExist(err) {
		return false
	}
	if _, err := w.ports.Reports.Get(ctx, c.ProjectID, "final-"+c.AttemptID); !os.IsNotExist(err) {
		return false
	}
	report, err := w.ports.Reports.Get(ctx, c.ProjectID, "r"+c.AttemptID)
	return ctx.Err() == nil && (os.IsNotExist(err) || err == nil && allowed != nil && reflect.DeepEqual(report, *allowed))
}

func (a *attempt) recoverUnstarted(ctx context.Context, w *Worker) error {
	svc, ok := w.provisioner.execution.(unstartedRecovery)
	allocated := a.beforeChainBase()
	if !ok || !(a.unstarted() || allocated) || time.Now().Before(a.NextCheck) || a.Rechecks >= 8 {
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
	if r.Status == "absent" && !allocated {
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
	if r.Grant != nil || !(r.Status == "unknown" && r.Outcome == nil || confirmed()) {
		return a.hold(w)
	}
	report := st.Report{ProjectID: c.ProjectID, AttemptID: c.AttemptID, ReportID: outcome.ReportID, Verification: "blocked", Summary: "Grant expired before workspace allocation. Contractor was not started."}
	if allocated {
		report.Summary = "Grant expired before the chain base was pinned. Contractor was not started."
		if !a.proveBeforeBase(ctx, w, &report) {
			return a.hold(w)
		}
		if !confirmed() {
			card, err := w.ports.Tasks.Get(ctx, c.Key)
			if err != nil || card.Key != c.Key || card.Generation != c.Generation ||
				card.Revision != c.ExpectedRevision+1 || card.Status != "running" {
				return a.hold(w)
			}
		}
	}
	// A lost Save or TaskService reply is resolved using the same IDs.
	if !allocated || !confirmed() {
		_ = w.ports.Reports.Save(ctx, report)
	}
	if allocated && !confirmed() && !a.proveBeforeBase(ctx, w, &report) {
		return a.hold(w)
	}
	// Require a positive readback even if the earlier absence check passed.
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
