package exchange

import (
	"context"
	"errors"
	"testing"
	"time"

	"forge.local/exchange/brokertest"
)

type timedDestination struct {
	destination
	ready, started chan time.Time
	release        chan struct{}
}

func (d *timedDestination) Ready(ctx context.Context, _ Order) error {
	deadline, _ := ctx.Deadline()
	d.ready <- deadline
	return ctx.Err()
}

func (d *timedDestination) Run(ctx context.Context, o Order) (string, error) {
	d.run.Add(1)
	deadline, _ := ctx.Deadline()
	d.started <- deadline
	select {
	case <-ctx.Done():
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			// A non-cooperative destination reports success too late.
			return "late-receipt", nil
		}
		return "", ctx.Err()
	case <-d.release:
		return "receipt-" + o.ID, nil
	}
}

func takeTimed(ctx context.Context, b *Bus, wait, processing time.Duration) (*timedDestination, <-chan error) {
	d := &timedDestination{ready: make(chan time.Time, 1), started: make(chan time.Time, 1), release: make(chan struct{})}
	done := make(chan error, 1)
	go func() { done <- b.TakeWithTimeouts(ctx, "delivery", d, wait, processing) }()
	return d, done
}

func started(t *testing.T, d *timedDestination, done <-chan error) time.Time {
	t.Helper()
	select {
	case deadline := <-d.started:
		if ready := <-d.ready; !ready.Equal(deadline) {
			t.Fatalf("Ready deadline %v differs from Run %v", ready, deadline)
		}
		return deadline
	case err := <-done:
		t.Fatalf("Take ended before Run: %v", err)
	}
	return time.Time{}
}

func TestTakeWithTimeoutsLateMessage(t *testing.T) {
	nc, _ := brokertest.Start(t)
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	const ackWait = 600 * time.Millisecond
	b, err := open(ctx, nc, "site", ackWait, "delivery")
	check(t, err)
	const wait, processing = 2 * time.Second, 4 * time.Second
	d, done := takeTimed(ctx, b, wait, processing)
	waitForPull(t, ctx, b)
	time.Sleep(wait / 2)
	o := Order{"late", "delivery", "stage", "approved-sha", time.Now().UTC().Add(time.Hour)}
	sent := time.Now()
	check(t, b.Send(ctx, o))
	deadline := started(t, d, done)
	if deadline.Before(sent.Add(processing)) || deadline.After(time.Now().Add(processing)) {
		t.Fatalf("processing deadline %v not based on receipt after %v", deadline, sent)
	}
	// A second subscriber waits across multiple AckWait intervals, past
	// the original pull deadline. Progress must prevent redelivery.
	other := new(destination)
	if e := b.TakeWithTimeouts(ctx, "delivery", other, 3*ackWait, time.Second); !errors.Is(e, context.DeadlineExceeded) {
		t.Fatalf("unexpected redelivery: %v", e)
	}
	close(d.release)
	check(t, <-done)
	r, err := b.Lookup(ctx, o.ID)
	check(t, err)
	if r.State != "done" || !r.Matches(o) || d.run.Load() != 1 || other.run.Load() != 0 || other.look.Load() != 0 {
		t.Fatal(r)
	}
}

func TestTakeWithTimeoutsCancellationAndRedelivery(t *testing.T) {
	nc, _ := brokertest.Start(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	b, err := open(ctx, nc, "site", 300*time.Millisecond, "delivery")
	check(t, err)
	o := Order{"cancel", "delivery", "stage", "approved-sha", time.Now().UTC().Add(time.Hour)}
	check(t, b.Send(ctx, o))
	owner, stop := context.WithCancel(ctx)
	defer stop()
	d, done := takeTimed(owner, b, time.Second, 5*time.Second)
	started(t, d, done)
	stop()
	if e := <-done; !errors.Is(e, context.Canceled) || !errors.Is(e, ErrUncertain) {
		t.Fatal(e)
	}
	r, err := b.Lookup(ctx, o.ID)
	check(t, err)
	if r.State != "unknown" || !r.Matches(o) {
		t.Fatal(r)
	}
	// Cancellation stopped progress. A redelivery must only read evidence.
	check(t, b.TakeWithTimeouts(ctx, o.To, d, 3*time.Second, time.Second))
	r, err = b.Lookup(ctx, o.ID)
	check(t, err)
	if r.State != "done" || r.Proof != "receipt-"+o.ID || d.run.Load() != 1 || d.look.Load() != 1 {
		t.Fatal(r)
	}
}

func TestTakeWithTimeoutsEarlierDeadline(t *testing.T) {
	nc, _ := brokertest.Start(t)
	b := connect(t, nc, "delivery")
	for _, shorter := range []string{"owner", "order"} {
		t.Run(shorter, func(t *testing.T) {
			now := time.Now().UTC()
			early, late := now.Add(3*time.Second), now.Add(time.Hour)
			owner, order := early, late
			if shorter == "order" {
				owner, order = late, early
			}
			ctx, cancel := context.WithDeadline(t.Context(), owner)
			defer cancel()
			o := Order{shorter, "delivery", "stage", "approved-sha", order}
			check(t, b.Send(ctx, o))
			d, done := takeTimed(ctx, b, 2*time.Second, 6*time.Second)
			if deadline := started(t, d, done); !deadline.Equal(early) {
				t.Fatalf("got %v want %v", deadline, early)
			}
			close(d.release)
			check(t, <-done)
		})
	}
}

func TestTakeWithTimeoutsOrderExpiresDuringRun(t *testing.T) {
	nc, _ := brokertest.Start(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	b, err := open(ctx, nc, "site", 300*time.Millisecond, "delivery")
	check(t, err)
	o := Order{"expire", "delivery", "stage", "approved-sha", time.Now().UTC().Add(time.Second)}
	check(t, b.Send(ctx, o))
	d, done := takeTimed(ctx, b, time.Second, 5*time.Second)
	started(t, d, done)
	if e := <-done; !errors.Is(e, context.DeadlineExceeded) || !errors.Is(e, ErrUncertain) {
		t.Fatal(e)
	}
	r, err := b.Lookup(ctx, o.ID)
	check(t, err)
	if r.State != "unknown" || !r.Matches(o) {
		t.Fatal(r)
	}
	// Expiry bars writes but must not prevent read-only reconciliation.
	check(t, b.TakeWithTimeouts(ctx, o.To, d, 3*time.Second, time.Second))
	if d.run.Load() != 1 || d.look.Load() != 1 {
		t.Fatalf("run=%d lookup=%d", d.run.Load(), d.look.Load())
	}
}

func waitForPull(t *testing.T, ctx context.Context, b *Bus) {
	t.Helper()
	for {
		info, err := b.routes["delivery"].Info(ctx)
		check(t, err)
		if info.NumWaiting == 1 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestTakeWithTimeoutsIdleCancellation(t *testing.T) {
	nc, _ := brokertest.Start(t)
	b := connect(t, nc, "delivery")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	owner, stop := context.WithCancel(ctx)
	defer stop()
	d, done := takeTimed(owner, b, 4*time.Second, time.Second)
	waitForPull(t, ctx, b)
	stop()
	if err := <-done; !errors.Is(err, context.Canceled) || d.run.Load() != 0 || d.look.Load() != 0 {
		t.Fatal(err)
	}
}
