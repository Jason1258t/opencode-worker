package delivery

import (
	"context"
	"time"
)

// ReviewClosure identifies a terminal Office event. The verification decision
// stays immutable. No publication may ever be attached to a closed review.
type ReviewClosure struct {
	OrderID string    `json:"orderId"`
	State   string    `json:"state"`
	Actor   string    `json:"actor"`
	At      time.Time `json:"at"`
}

func OfficeReviewID(attempt string) string {
	return "verify-" + sum([]byte(attempt))[:40]
}

func (c ReviewClosure) valid(d Decision) bool {
	return c.OrderID == OfficeReviewID(d.Order.AttemptID) &&
		id.MatchString(c.Actor) && !c.At.IsZero() &&
		// Cancellation or denial can race verification of a running order.
		(c.State == "cancelled" || c.State == "denied" || c.State == "rejected" && !c.At.Before(d.At))
}

// OpenReview finds the only unstarted chain review, even after the Worker
// stops advertising the attempt. A started delivery belongs to reconciliation.
func (g *Gate) OpenReview(ctx context.Context) (*AcceptanceOrder, error) {
	if !g.ChainEnabled() {
		return nil, nil
	}
	records, err := g.readJournal(ctx, "")
	if err != nil {
		return nil, err
	}
	var open *AcceptanceOrder
	for key, r := range records {
		if r.Closure != nil || r.Delivery != nil {
			continue
		}
		plan, err := g.profile.planForRecord(key, r)
		o := r.Decision.Order
		if err != nil || open != nil || !id.MatchString(o.TaskID) {
			return nil, ErrConflict
		}
		if _, err = r.confirmations(plan, o.TaskID, key, o.SHA256); err != nil {
			return nil, err
		}
		open = &o
	}
	return open, nil
}

// CloseReview records the event verified by the Office dispatcher. Recheck
// the exact review and absence of any delivery intent under the writer lock.
func (s Service) CloseReview(p Profile, o AcceptanceOrder, c ReviewClosure) (Record, error) {
	if p.Chain == nil || p.ProjectID != o.ProjectID || o.ID != o.AttemptID || !id.MatchString(o.TaskID) {
		return Record{}, ErrDenied
	}
	return s.withRecord(p.ProjectID, o.ID, func(r *Record, save func() error) error {
		if !equal(o, r.Decision.Order) || !c.valid(r.Decision) || r.Delivery != nil || len(r.Receipts) != 0 {
			return ErrConflict
		}
		plan, err := p.planForRecord(o.ID, *r)
		if err != nil {
			return err
		}
		if err = r.validateReview(plan, o.TaskID, o.ID, o.SHA256); err != nil {
			return err
		}
		if r.Closure != nil {
			if !equal(*r.Closure, c) {
				return ErrConflict
			}
			return nil
		}
		r.Closure = &c
		return save()
	})
}

// ClosedReview returns evidence for one exact preliminary report. An
// incomplete review, a changed plan or an unknown write cannot fail a task.
func (g *Gate) ClosedReview(ctx context.Context, project, task, attempt, sha, base, tree string, due time.Time) (string, string, error) {
	if !g.ChainEnabled() || project != g.profile.ProjectID || !id.MatchString(task) {
		return "", "", ErrDenied
	}
	plan, err := g.profile.ForVerified(attempt, base, tree)
	if err != nil {
		return "", "", err
	}
	records, err := g.readJournal(ctx, attempt)
	if err != nil {
		return "", "", err
	}
	r := records[attempt]
	if r.Closure == nil {
		return "", "", nil
	}
	if !r.Decision.Order.ExpiresAt.Equal(due) {
		return "", "", ErrDenied
	}
	if _, err = r.confirmations(plan, task, attempt, sha); err != nil {
		return "", "", err
	}
	if _, err = g.verifyChain(ctx, records, ""); err != nil {
		return "", "", err
	}
	return r.Closure.OrderID, r.Closure.State, nil
}
