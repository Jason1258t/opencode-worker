package worker

import (
	"context"
	"errors"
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
