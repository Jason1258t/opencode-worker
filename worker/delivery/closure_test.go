package delivery

import (
	"testing"
	"time"
)

func TestCloseReviewRequiresExactUnstartedDecision(t *testing.T) {
	f, gate, _, _ := chainFixture(t)
	root := f.profile.Chain.BaseCommit
	c := chainCandidate(t, f, root, "one")
	has := func(want bool) {
		t.Helper()
		got, err := gate.HasAttempt(t.Context(), "site", "one")
		must(t, err)
		if got != want {
			t.Fatal("incorrect journal membership")
		}
	}
	has(false)
	if _, err := gate.HasAttempt(t.Context(), "foreign", "one"); err != ErrDenied {
		t.Fatal(err)
	}
	c.accept(t)
	has(true)
	event := ReviewClosure{OrderID: OfficeReviewID("one"), State: "rejected", Actor: "coder", At: time.Now().UTC()}
	for _, change := range []func(*AcceptanceOrder, *ReviewClosure){
		func(o *AcceptanceOrder, _ *ReviewClosure) { o.TaskID = "other" },
		func(o *AcceptanceOrder, _ *ReviewClosure) { o.SHA256 = sum([]byte("other")) },
		func(o *AcceptanceOrder, _ *ReviewClosure) { o.ExpiresAt = o.ExpiresAt.Add(time.Second) },
		func(_ *AcceptanceOrder, e *ReviewClosure) { e.OrderID = OfficeReviewID("other") },
		func(_ *AcceptanceOrder, e *ReviewClosure) { e.State = "approved" },
		func(_ *AcceptanceOrder, e *ReviewClosure) { e.At = time.Time{} },
	} {
		order, proof := c.review, event
		change(&order, &proof)
		_, err := c.CloseReview(f.profile, order, proof)
		want(t, err, ErrConflict)
	}
	_, _, err := gate.NextBase(t.Context(), "site", root)
	want(t, err, ErrUnknown)
	for range 2 {
		record, err := c.CloseReview(f.profile, c.review, event)
		must(t, err)
		if record.Closure == nil || *record.Closure != event {
			t.Fatal("missing or changed event")
		}
	}
	has(true)
	_, err = c.deliver()
	want(t, err, ErrDenied)
	_, err = c.Reconcile(t.Context(), c.profile, c.order, "ops")
	want(t, err, ErrDenied)
	_, err = c.Review(c.profile, c.review, "qa", c.path, true, "reviewed")
	want(t, err, ErrDenied)
	_, _, err = gate.CurrentBase(t.Context(), "site", root, "one")
	want(t, err, ErrDenied)
	wrong := event
	wrong.State = "cancelled"
	_, err = c.CloseReview(f.profile, c.review, wrong)
	want(t, err, ErrConflict)
	second := chainCandidate(t, f, root, "two")
	second.accept(t)
	second.Adapters["merge"] = &lost{Adapter: ProjectGit{}}
	_, err = second.deliver()
	want(t, err, ErrUnknown)
	event.At = time.Now().UTC()
	event.OrderID = OfficeReviewID("two")
	_, err = second.CloseReview(f.profile, second.review, event)
	want(t, err, ErrConflict)
	_, _, err = gate.NextBase(t.Context(), "site", root)
	want(t, err, ErrUnknown)
}
