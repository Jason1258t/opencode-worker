package dispatch

import (
	"errors"
	"testing"
	"time"

	"forge.local/worker/delivery"
	"forge.local/worker/office"
)

func TestCloseManualChainReview(t *testing.T) {
	for _, tc := range []string{"reject", "expire"} {
		t.Run(tc, func(t *testing.T) {
			ctx := t.Context()
			d, src, roster, p, reopen := chainFixture(t)
			p.Steps = p.Steps[:1]
			d.policy.ManualApproval = true
			open := func() {
				check(t, d.store.Close())
				var err error
				d, err = New(d.policy, roster, p, d.service.StateDir, src, reopen().store)
				check(t, err)
			}
			open()
			c := &src.items[0]
			c.DeliveryID = d.identity
			if tc == "expire" {
				c.Due = time.Now().UTC().Add(6 * time.Second)
			}
			q := new(queue)
			verify, ship := ids(c.AttemptID)
			check(t, d.Poll(ctx, q))
			check(t, d.Poll(ctx, q))
			before, err := d.service.Status("site", c.AttemptID)
			check(t, err)
			if _, _, err = d.gate.NextBase(ctx, "site", c.BaseCommit); !errors.Is(err, delivery.ErrUnknown) {
				t.Fatalf("open review not blocking: %v", err)
			}
			state := "rejected"
			if tc == "reject" {
				_, err = d.step(ctx, "coder", verify, "reject", office.Request{Text: "needs changes"})
				check(t, err)
			} else {
				time.Sleep(time.Until(c.Due))
				state = "cancelled"
			}
			items := src.items
			src.items = nil
			open()
			check(t, d.Poll(ctx, q))
			open()
			check(t, d.Poll(ctx, q))
			_, base, err := d.gate.NextBase(ctx, "site", c.BaseCommit)
			check(t, err)
			after, err := d.service.Status("site", c.AttemptID)
			check(t, err)
			if base != c.BaseCommit || after.Decision.Order != before.Decision.Order || after.Decision.Proof.Commit != before.Decision.Proof.Commit || after.Delivery != nil || len(after.Receipts) != 0 || len(q.sent) != 0 {
				t.Fatal("changed evidence or dispatched without approval")
			}
			o, err := d.step(ctx, "coder", verify, "show", office.Request{})
			check(t, err)
			if o.State != state || len(o.History) != 4 {
				t.Fatalf("order after restart: %+v", o)
			}
			if _, err = d.step(ctx, "coder", verify, "approve", office.Request{}); err == nil {
				t.Fatal("late approval")
			}
			if _, err = d.grant(ctx, ship); err == nil {
				t.Fatal("granted closed review")
			}
			src.items = items
			if tc == "reject" {
				check(t, d.Poll(ctx, q))
				if len(q.sent) != 0 {
					t.Fatal("redelivered closed review")
				}
			}
			c.AttemptID = "run2"
			c.Due = time.Now().UTC().Add(time.Hour)
			verify, ship = ids(c.AttemptID)
			check(t, d.Poll(ctx, q))
			if len(q.sent) != 0 {
				t.Fatal("new attempt reused previous approval")
			}
			_, err = d.step(ctx, "coder", verify, "approve", office.Request{})
			check(t, err)
			check(t, d.Poll(ctx, q))
			if len(q.sent) != 1 || q.sent[0].ID != ship {
				t.Fatal(q.sent)
			}
			_, err = d.Run(ctx, q.sent[0])
			check(t, err)
			_, base, err = d.gate.NextBase(ctx, "site", c.BaseCommit)
			check(t, err)
			if base == c.BaseCommit {
				t.Fatal("approved plan did not advance branch")
			}
		})
	}
}
