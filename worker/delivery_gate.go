package worker

import (
	"context"
	"errors"
	"reflect"
	"regexp"
	"slices"
	"time"
	"unicode/utf8"

	st "forge.local/contracts/storage/v1"
	t "forge.local/contracts/taskservice/v1"
)

// DeliveryGate reads independent confirmation for one exact patch. Identity
// returns a stable, non-secret profile ID without I/O. Check must be read-only,
// respect cancellation and return nil, nil while evidence is still pending.
// The supervisor and local status readers may check the same attempt concurrently.
type DeliveryGate interface {
	Identity() string
	Check(ctx context.Context, project, task, attempt, sha string) ([]st.Receipt, error)
}

func (a *attempt) requiresDelivery() bool {
	return a.Git != nil && a.Git.DeliveryID != "" && a.Outcome.Status == "done"
}

func (a *attempt) interrupt(w *Worker) error {
	a.Stage = "interrupted"
	a.Status = "unknown"
	return w.save()
}

var operationID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

func confirmed(attemptID string, receipts []st.Receipt) bool {
	seen := map[string]bool{"store-" + attemptID: true, "verify-" + attemptID: true}
	for _, r := range receipts {
		if r.Status != "confirmed" || !operationID.MatchString(r.OperationID) || seen[r.OperationID] ||
			!utf8.ValidString(r.Evidence) || utf8.RuneCountInString(r.Evidence) > 512 {
			return false
		}
		switch r.Kind {
		case "branch", "pr", "merge", "release", "deploy", "terminal", "other":
		default:
			return false
		}
		seen[r.OperationID] = true
	}
	return len(receipts) > 0
}

type deliveryWait struct {
	cancel context.CancelFunc
	done   chan []st.Receipt
}

// Only the supervisor touches the checkpoint. A restart can repeat the read,
// but never the Contractor or a publication. Stop renewal before the supervisor
// looks up the current grant for Finish.
func (s *Supervisor) startDelivery(w *Worker, a *attempt, g t.Grant, gate DeliveryGate) {
	ctx, cancel := context.WithDeadline(context.Background(), a.Due)
	wait := &deliveryWait{cancel: cancel, done: make(chan []st.Receipt, 1)}
	s.deliveries[g.AttemptID] = wait
	exec := w.provisioner.execution
	identity, sha := a.Git.DeliveryID, a.Git.Result.SHA256
	kept := make(chan bool, 1)
	go func() {
		ok := keepGrant(ctx, exec, g)
		if !ok {
			cancel()
		}
		kept <- ok
	}()
	go func() {
		receipts := checkDelivery(ctx, exec, g, gate, identity, sha)
		cancel()
		if !<-kept {
			receipts = nil
		}
		wait.done <- receipts
	}()
}

func checkDelivery(ctx context.Context, exec t.Execution, g t.Grant, gate DeliveryGate, identity, sha string) []st.Receipt {
	for ctx.Err() == nil && time.Until(g.ValidUntil) > 5*time.Second && gate.Identity() == identity {
		op, cancel := context.WithTimeout(ctx, 10*time.Second)
		receipts, err := gate.Check(op, g.ProjectID, g.TaskID, g.AttemptID, sha)
		expired := op.Err() != nil
		cancel()
		if err != nil || expired {
			return nil
		}
		if receipts != nil {
			return slices.Clone(receipts)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Second):
		}
		next, ok := deliveryGrant(ctx, exec, g)
		if !ok {
			return nil
		}
		g = next
	}
	return nil
}

// Retry transient reads only. An unknown resolution or a changed owner
// immediately stops the wait, even if a concurrent renewal may succeed.
func deliveryGrant(ctx context.Context, exec t.Execution, g t.Grant) (t.Grant, bool) {
	ctx, stop := context.WithDeadline(ctx, g.ValidUntil.Add(-5*time.Second))
	defer stop()
	for n := 0; n < 3 && ctx.Err() == nil; n++ {
		if n > 0 {
			select {
			case <-ctx.Done():
				return t.Grant{}, false
			case <-time.After(time.Duration(n) * 150 * time.Millisecond):
			}
		}
		op, cancel := context.WithTimeout(ctx, 3*time.Second)
		r, err := exec.Lookup(op, g.Key, g.Generation, g.AttemptID)
		cancel()
		if errors.Is(err, t.ErrUnavailable) || errors.Is(err, context.DeadlineExceeded) {
			continue
		}
		if err != nil || ctx.Err() != nil || r.Status != "active" || r.Outcome != nil || r.Grant == nil || r.Grant.Claim != g.Claim || g.Fence == "" || r.Grant.Fence != g.Fence {
			break
		}
		return *r.Grant, true
	}
	return t.Grant{}, false
}

func (s *Supervisor) pollDelivery(ctx context.Context, w *Worker, a *attempt) error {
	id := a.Claim.AttemptID
	wait := s.deliveries[id]
	select {
	case receipts := <-wait.done:
		delete(s.deliveries, id)
		if _, ok := a.binding(ctx, w); !ok || !confirmed(id, receipts) || !time.Now().Before(a.Due) {
			return a.interrupt(w)
		}
		// Freeze evidence and the new immutable report ID before saving it.
		a.Git.Receipts = receipts
		a.Outcome.ReportID = "final-" + id
		a.Stage = "confirmed"
		return w.save()
	default:
		// Expire the reservation's wait even if the adapter is slow to
		// acknowledge cancellation. Close still drains the caller-owned port.
		if !time.Now().Before(a.Due) {
			wait.cancel()
			return a.interrupt(w)
		}
		return nil
	}
}

// A terminal review is distinct from a missing receipt. Only the bound gate
// can prove the exact package was closed before a delivery intent existed.
type closedReviewSource interface {
	ClosedReview(ctx context.Context, project, task, attempt, sha, base, tree string, due time.Time) (orderID, state string, err error)
}

// Some TaskService adapters can authenticate an expired grant without
// reviving it. An ordinary unknown Lookup is never enough to release a slot.
type expiredReviewService interface {
	InterruptedOutcome(context.Context, t.Claim, string) (*t.Outcome, error)
	FailInterrupted(context.Context, t.Write, t.Claim, string) (t.Task, error)
}

// The dispatcher's cancellation can arrive after the delivery timer. Keep
// the reservation until both the terminal event and original grant match.
func (a *attempt) recoverClosedReview(ctx context.Context, w *Worker) error {
	g, c := a.Git, a.Claim
	if !g.Chain || g.Fence == "" || g.Result.Reason != "passed" || g.Result.SHA256 == "" ||
		a.ReportID == "" || a.ReportID != g.PreliminaryID || a.ReportID != a.Outcome.ReportID ||
		len(g.Receipts) != 0 || a.Cancel || a.UnknownDelivery || time.Now().Before(a.NextCheck) || a.Rechecks >= 8 {
		return nil
	}
	// Expiry can interrupt the supervisor before the cancelled grant
	// renewal and read goroutines exit. Drain them before checking ownership.
	if wait := w.supervisor.deliveries[c.AttemptID]; wait != nil {
		select {
		case receipts := <-wait.done:
			delete(w.supervisor.deliveries, c.AttemptID)
			if len(receipts) > 0 {
				a.UnknownDelivery = true
				return w.save()
			}
		default:
			return nil
		}
	}
	b, ok := a.binding(ctx, w)
	if !ok {
		return a.hold(w)
	}
	source, ok := b.gate.(closedReviewSource)
	if !ok {
		return nil
	}
	id, state, err := source.ClosedReview(ctx, c.ProjectID, c.TaskID, c.AttemptID, g.Result.SHA256, g.Commit, g.Result.Tree, a.Due)
	if err == nil && id == "" {
		// A delayed dispatcher can still close the review after this tick.
		a.NextCheck = time.Now().Add(5 * time.Second)
		return nil
	}
	if err != nil || !operationID.MatchString(id) || (state != "rejected" && state != "denied" && state != "cancelled") {
		return a.hold(w)
	}
	if !a.matchesPreliminary(ctx, w) {
		return a.hold(w)
	}
	report := a.gitReport()
	report.ReportID = "final-" + c.AttemptID
	report.Verification = "blocked"
	report.Summary += ". Acceptance " + state + " before delivery."
	report.Receipts = append(report.Receipts, st.Receipt{OperationID: id, Kind: "other", Status: "failed", Evidence: "Acceptance " + state + " before delivery"})
	outcome := t.Outcome{Status: "failed", ReportID: report.ReportID}
	exec := w.provisioner.execution
	r, err := exec.Lookup(ctx, c.Key, c.Generation, c.AttemptID)
	if err != nil {
		return a.hold(w)
	}
	expired, canExpire := exec.(expiredReviewService)
	done := false
	switch r.Status {
	case "finished":
		if r.Outcome == nil || *r.Outcome != outcome {
			return a.hold(w)
		}
		done = true
	case "active":
		if r.Outcome != nil || r.Grant == nil || r.Grant.Claim != c || r.Grant.Fence != g.Fence || !r.Grant.ValidUntil.After(time.Now()) {
			return a.hold(w)
		}
	case "unknown":
		if !canExpire || r.Outcome != nil || r.Grant != nil {
			return a.hold(w)
		}
		actual, e := expired.InterruptedOutcome(ctx, c, g.Fence)
		if e != nil || actual != nil && *actual != outcome {
			return a.hold(w)
		}
		done = actual != nil
	default:
		return a.hold(w)
	}
	// Save is immutable. A lost TaskService reply must find this exact report.
	if !done && a.Stage != "closing-review" {
		_ = w.ports.Reports.Save(ctx, report)
	}
	saved, err := w.ports.Reports.Get(ctx, c.ProjectID, report.ReportID)
	if err != nil || !reflect.DeepEqual(saved, report) {
		return a.hold(w)
	}
	if done {
		if a.Stage != "closing-review" {
			return a.hold(w)
		}
		a.Outcome = outcome
		a.ReportID = report.ReportID
		return a.close(w)
	}
	if a.Stage != "closing-review" {
		a.Stage = "closing-review"
		a.Rechecks = 0
		return w.save()
	}
	// Each subsequent tick begins with Lookup, including after a lost reply.
	if r.Status == "active" {
		_, err = exec.Finish(ctx, a.write("finish"), *r.Grant, outcome)
	} else {
		_, err = expired.FailInterrupted(ctx, t.Write{ActorID: c.WorkerID, IdempotencyKey: report.ReportID}, c, g.Fence)
	}
	if err != nil {
		return a.hold(w)
	}
	return nil
}
