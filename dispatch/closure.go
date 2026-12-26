package dispatch

import (
	"context"
	"errors"
	"time"

	"forge.local/worker/delivery"
	"forge.local/worker/office"
)

var errReviewClosed = errors.New("dispatch: review closed without delivery")

func (d *Dispatcher) matchesAcceptance(a *office.Order, o delivery.AcceptanceOrder) bool {
	return a.ID == delivery.OfficeReviewID(o.AttemptID) && a.Kind == "acceptance" &&
		a.Project == o.ProjectID && a.Subject == o.SHA256 && a.Task == o.TaskID && a.Attempt == o.AttemptID &&
		a.Sender == d.policy.Contractor && a.Target == o.Owner && a.Deadline.Equal(o.ExpiresAt) &&
		a.Expected == "Verify the Worker report and the pinned delivery policy "+d.identity
}

// Office owns the terminal decision. Read it again on every recovery until
// Delivery confirms the same event. Neither a missing candidate nor a timeout
// alone is proof that publication is impossible.
func (d *Dispatcher) closeUnapproved(ctx context.Context) error {
	review, err := d.gate.OpenReview(ctx)
	if err != nil || review == nil {
		return err
	}
	id := delivery.OfficeReviewID(review.AttemptID)
	a, err := d.step(ctx, d.policy.Contractor, id, "show", office.Request{})
	if err != nil {
		return err
	}
	if !d.matchesAcceptance(a, *review) {
		return delivery.ErrDenied
	}
	if !time.Now().Before(a.Deadline) && (a.State == "submitted" || a.State == "running") {
		a, err = d.step(ctx, d.policy.Contractor, id, "cancel", office.Request{Text: "Acceptance deadline expired before approval"})
		if err != nil {
			return err
		}
		if !d.matchesAcceptance(a, *review) {
			return delivery.ErrDenied
		}
	}
	actor := d.policy.Contractor
	switch a.State {
	case "denied":
		actor = d.profile.Reviewer
	case "rejected", "cancelled":
	default:
		return nil
	}
	if len(a.History) == 0 {
		return office.ErrInvalid
	}
	event := a.History[len(a.History)-1]
	if event.State != a.State || event.Actor != actor {
		return office.ErrInvalid
	}
	_, err = d.service.CloseReview(d.profile, *review, delivery.ReviewClosure{OrderID: id, State: event.State, Actor: event.Actor, At: event.At})
	return err
}
