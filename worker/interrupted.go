package worker

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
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

// An operator on the private socket or a confirmed terminal Office
// review can resolve an expired grant. Both require the original owner,
// the exact claim and the fence. Ordinary unknown lookups are insufficient.
type interruptedRecovery interface {
	InterruptedOutcome(context.Context, t.Claim, string) (*t.Outcome, error)
	FailInterrupted(context.Context, t.Write, t.Claim, string) (t.Task, error)
}

// A Gate.Check returning no receipts also covers in-flight deliveries.
// Recovery requires an explicit negative read from the pinned journal.
type attemptJournal interface {
	HasAttempt(context.Context, string, string) (bool, error)
}

type interruptionReview struct {
	Epoch, Proof string
	At           time.Time
}

// A running checkpoint with a lost handle precedes *all* publication.
// Deliberately exclude interrupted verification results and deliveries.
func (a *attempt) lostProcess() bool {
	g := a.Git
	return a.Stage == "interrupted" && a.Status == "unknown" &&
		g != nil && g.Fence != "" && gitOID.MatchString(g.Commit) &&
		!a.Started.IsZero() && a.Due.After(a.Started) && a.Ended.IsZero() &&
		a.SessionID == a.sessionID() && a.ReportID == "" && a.Outcome == (t.Outcome{}) &&
		!a.UnknownDelivery && g.Result == (runner.Result{}) &&
		g.PreliminaryID == "" && len(g.Receipts) == 0
}

func (a attempt) stoppedProcess(ctx context.Context, w *Worker) (int, error) {
	var pgid int
	err := w.state.QueryRowContext(ctx, "SELECT pgid FROM process_group WHERE attempt=?", a.Claim.AttemptID).Scan(&pgid)
	if err != nil {
		return 0, ErrBusy
	}
	if g := a.Git.Guard; g != nil {
		if !g.Idle(a.Workspace, pgid) {
			return 0, ErrBusy
		}
	} else if pgid <= 1 || pgid > 1<<31-1 || syscall.Kill(-pgid, 0) != syscall.ESRCH {
		// Pre-upgrade attempts have no launch gate. Never trust a missing
		// process group or zero, which can include a live tool.
		return 0, ErrBusy
	}
	return pgid, nil
}

func (a attempt) inspectProcess(ctx context.Context, w *Worker) (Object, error) {
	c := a.Claim
	if !a.lostProcess() || c.WorkerID != w.cfg.Worker.ID || w.supervisor.jobs[c.AttemptID] != nil || w.supervisor.deliveries[c.AttemptID] != nil {
		return nil, t.ErrState
	}
	b, ok := a.binding(ctx, w)
	if !ok || !a.Git.matchesBase(b.contractor.Commit) {
		return nil, ErrForbidden
	}
	if filepath.Dir(a.Workspace) != w.cfg.Worker.DataDir || !strings.HasPrefix(filepath.Base(a.Workspace), "work-"+c.AttemptID+"-") || Private(a.Workspace, os.ModeDir) != nil {
		return nil, ErrForbidden
	}
	pgid, err := a.stoppedProcess(ctx, w)
	if err != nil {
		return nil, err
	}
	if _, err := w.ports.Reports.Get(ctx, c.ProjectID, "r"+c.AttemptID); !os.IsNotExist(err) {
		return nil, t.ErrUnknown
	}
	if _, err := w.ports.Blobs.Stat(ctx, c.ProjectID, "patch-"+c.AttemptID); !os.IsNotExist(err) {
		return nil, t.ErrUnknown
	}
	if b.gate != nil {
		journal, ok := b.gate.(attemptJournal)
		if !ok {
			return nil, ErrForbidden
		}
		if found, err := journal.HasAttempt(ctx, c.ProjectID, c.AttemptID); err != nil || found {
			return nil, t.ErrUnknown
		}
	}
	seal, err := runner.Fingerprint(a.Workspace)
	if err != nil || ctx.Err() != nil {
		return nil, t.ErrUnknown
	}
	epoch := w.epoch
	if a.Recovery != nil {
		epoch = a.Recovery.Epoch
	}
	pending := a.Recovery != nil
	a.Recovery = nil
	data, err := json.Marshal([]any{"interrupted-v1", w.durable.Authority, epoch, a, pgid, seal})
	if err != nil {
		return nil, err
	}
	view := a.view()
	view["proof"] = fmt.Sprintf("crash-%x", sha256.Sum256(data))
	if pgid == runner.Preparing {
		view["launchState"] = "before-permit"
	} else {
		view["processGroup"] = pgid
	}
	view["workspace"], view["workspaceSHA256"] = a.Workspace, seal
	view["baseCommit"], view["resolutionPending"] = a.Git.Commit, pending
	return view, nil
}

// Caller holds w.mu through the operator decision. No tick or restart
// submits this command. A pending decision can only resume with its proof.
func (a *attempt) reconcileInterrupted(ctx context.Context, w *Worker, q Request) (Object, error) {
	svc, ok := w.provisioner.execution.(interruptedRecovery)
	resolve := q.Op == "attempt resolve"
	if !ok || !w.durable.Paused || w.stopping || resolve && (!q.Stopped || !q.EffectsChecked || q.Key == "") {
		return nil, ErrForbidden
	}
	if a.Stage == "closed" && a.Recovery != nil && (!resolve || q.Key == a.Recovery.Proof) {
		return a.view(), nil
	}
	view, err := a.inspectProcess(ctx, w)
	if err != nil {
		return nil, err
	}
	proof := view["proof"].(string)
	if resolve && proof != q.Key || a.Recovery != nil && a.Recovery.Proof != proof {
		return nil, t.ErrConflict
	}
	c := a.Claim
	outcome := t.Outcome{Status: "failed", ReportID: proof}
	lookup := func() (*t.Outcome, error) { return svc.InterruptedOutcome(ctx, c, a.Git.Fence) }
	actual, err := lookup()
	if err != nil {
		return nil, err
	}
	if actual != nil {
		if a.Recovery == nil || *actual != outcome {
			return nil, t.ErrState
		}
	} else {
		card, err := w.ports.Tasks.Get(ctx, c.Key)
		if err != nil || card.Key != c.Key || card.Generation != c.Generation || card.Status != "running" || card.Revision != c.ExpectedRevision+1 {
			return nil, t.ErrState
		}
	}
	if !resolve {
		return view, nil
	}
	if a.Recovery == nil {
		a.Recovery = &interruptionReview{Epoch: w.epoch, Proof: proof, At: time.Now().UTC()}
		if err := w.save(); err != nil {
			return nil, t.ErrUnknown
		}
	}
	report := st.Report{ProjectID: c.ProjectID, AttemptID: c.AttemptID, ReportID: proof, Verification: "blocked",
		Summary: fmt.Sprintf("Local operator confirmed tool stopped and effects reconciled at %s. Unverified workspace retained. Git %s, workspace SHA-256 %s.", a.Recovery.At.Format(time.RFC3339Nano), a.Git.Commit, view["workspaceSHA256"])}
	if actual == nil {
		_ = w.ports.Reports.Save(ctx, report)
	}
	saved, err := w.ports.Reports.Get(ctx, c.ProjectID, proof)
	if err != nil || !reflect.DeepEqual(saved, report) {
		return nil, t.ErrUnknown
	}
	if actual == nil {
		// Check again after history I/O. TaskService repeats its ownership
		// and revision checks atomically with the failed-only transition.
		fresh, err := a.inspectProcess(ctx, w)
		if err != nil || fresh["proof"] != proof {
			return nil, t.ErrUnknown
		}
		_, _ = svc.FailInterrupted(ctx, t.Write{ActorID: c.WorkerID, IdempotencyKey: proof}, c, a.Git.Fence)
		actual, err = lookup()
		if err != nil || actual == nil || *actual != outcome {
			return nil, t.ErrUnknown
		}
	}
	end, g := *a, *a.Git
	g.Result.Reason = "operator_reconciled"
	end.Git, end.Outcome, end.Ended, end.ReportID = &g, outcome, a.Recovery.At, proof
	if err := end.record(ctx, w, true); err != nil {
		return nil, t.ErrUnknown
	}
	*a = end
	if err := a.close(w); err != nil {
		return nil, t.ErrUnknown
	}
	if a.Git.Guard != nil {
		a.Git.Guard.Remove(a.Workspace)
	}
	return a.view(), nil
}
