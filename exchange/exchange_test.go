package exchange

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/exchange/brokertest"
	"github.com/nats-io/nats.go"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func connect(t *testing.T, nc *nats.Conn, departments ...string) *Bus {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	bus, err := open(ctx, nc, "site", time.Second, departments...)
	check(t, err)
	return bus
}

type destination struct {
	run, look atomic.Int32
	lost      bool
}

func (d *destination) Run(ctx context.Context, o Order) (string, error) {
	d.run.Add(1)
	if d.lost {
		return "", context.DeadlineExceeded
	}
	return "receipt-" + o.ID, nil
}
func (d *destination) Lookup(ctx context.Context, o Order) (string, error) {
	d.look.Add(1)
	if d.lost {
		return "", ErrUncertain
	}
	return "receipt-" + o.ID, nil
}

func TestRestartAndReconcile(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 18*time.Second)
	defer cancel()
	nc, restart := brokertest.Start(t)
	b := connect(t, nc, "delivery", "review")
	o := Order{"ship1", "delivery", "stage", "approved-sha", time.Now().UTC().Add(time.Hour)}
	check(t, b.Send(ctx, o))
	check(t, b.Send(ctx, o))
	other := o
	other.Input = "another-sha"
	if e := b.Send(ctx, other); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	// Producer disconnected and broker crashed before consumer ever came online.
	b = connect(t, restart(), "delivery", "review")
	d := &destination{lost: true}
	if e := b.Take(ctx, "delivery", d); !errors.Is(e, ErrUncertain) {
		t.Fatal(e)
	}
	b = connect(t, restart(), "delivery", "review")
	if e := b.Take(ctx, "delivery", d); !errors.Is(e, ErrUncertain) {
		t.Fatal(e)
	}
	r, e := b.Lookup(ctx, o.ID)
	check(t, e)
	if r.State != "unknown" || d.run.Load() != 1 || d.look.Load() != 1 {
		t.Fatal(r)
	}
	d.lost = false
	check(t, b.Take(ctx, "delivery", d))
	check(t, b.Send(ctx, o))
	r, e = b.Lookup(ctx, o.ID)
	check(t, e)
	if r.State != "done" || r.Proof != "receipt-ship1" || d.run.Load() != 1 || d.look.Load() != 2 {
		t.Fatal(r)
	}
	info, e := b.stream.Info(ctx)
	check(t, e)
	if info.State.Msgs != 0 {
		t.Fatal(info.State.Msgs)
	}
	t.Log("2 broker crashes, lost external reply, 1 execution, 2 lookups, 0 remaining messages")
}

func TestParallelModules(t *testing.T) {
	nc, _ := brokertest.Start(t)
	var depts []string
	for i := range 8 {
		depts = append(depts, fmt.Sprintf("dept%d", i))
	}
	b := connect(t, nc, depts...)
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	var done atomic.Int32
	for _, dept := range depts {
		wg.Go(func() {
			d := new(destination)
			for n := range 32 {
				o := Order{fmt.Sprintf("%s-%d", dept, n), dept, "audit", "cache", time.Now().UTC().Add(time.Hour)}
				if e := b.Send(ctx, o); e != nil {
					t.Error(e)
					return
				}
				if e := b.Take(ctx, dept, d); e != nil {
					t.Error(e)
					return
				}
				r, e := b.Lookup(ctx, o.ID)
				if e != nil || r.Proof != "receipt-"+o.ID {
					t.Error(r, e)
					return
				}
				done.Add(1)
			}
			if d.run.Load() != 32 || d.look.Load() != 0 {
				t.Error(dept)
			}
		})
	}
	wg.Wait()
	info, err := b.stream.Info(ctx)
	check(t, err)
	if done.Load() != 256 || info.State.Msgs != 0 {
		t.Fatal(done.Load(), info.State.Msgs)
	}
	t.Log("8 inboxes, 256 verified receipts, empty queue")
}

func TestUnackedAndExpired(t *testing.T) {
	nc, _ := brokertest.Start(t)
	b := connect(t, nc, "qa")
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	o := Order{"package", "qa", "review", "sha", time.Now().UTC().Add(650 * time.Millisecond)}
	check(t, b.Send(ctx, o))
	if _, err := b.routes["qa"].Next(); err != nil {
		t.Fatal(err)
	}
	// Lost before any handler ran. On redelivery the deadline has elapsed.
	d := new(destination)
	check(t, b.Take(ctx, "qa", d))
	r, err := b.Lookup(ctx, o.ID)
	check(t, err)
	if r.State != "expired" || d.run.Load() != 0 {
		t.Fatal(r)
	}
	if e := b.Send(ctx, o); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	o.To = "*"
	o.Deadline = time.Now().Add(time.Minute)
	if e := b.Send(ctx, o); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
}

func TestArchiveOfflineAndReplay(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	nc, restart := brokertest.Start(t)
	b := connect(t, nc, "qa")
	o := Order{"approval", "qa", "review", "private_ref", time.Now().UTC().Add(time.Hour)}
	check(t, b.Send(ctx, o))
	check(t, b.Take(ctx, "qa", new(destination)))
	f, err := OpenFeed(ctx, restart(), "site")
	check(t, err)
	var attempted Event
	offline := errors.New("archive offline")
	err = f.Next(ctx, func(_ context.Context, e Event) error { attempted = e; return offline })
	if !errors.Is(err, offline) {
		t.Fatal(err)
	}
	var events []Event
	for _, state := range []string{"pending", "unknown", "done"} {
		check(t, f.Next(ctx, func(_ context.Context, e Event) error {
			if e.Project != "site" || e.ID != o.ID || e.To != "qa" || e.Kind != "review" || e.State != state || e.Revision != uint64(len(events)+1) || e.At.IsZero() {
				t.Fatal(e)
			}
			events = append(events, e)
			return nil
		}))
	}
	if events[0] != attempted {
		t.Fatal("failed write did not redeliver the same event")
	}
	idle, cancelIdle := context.WithTimeout(ctx, 150*time.Millisecond)
	defer cancelIdle()
	if e := f.Next(idle, func(context.Context, Event) error { return ErrInvalid }); !errors.Is(e, context.DeadlineExceeded) {
		t.Fatal(e)
	}
}

func TestIdlePullDoesNotRequireReconciliation(t *testing.T) {
	nc, _ := brokertest.Start(t)
	bus := connect(t, nc, "delivery")
	ctx, cancel := context.WithTimeout(t.Context(), 1200*time.Millisecond)
	defer cancel()
	if err := bus.Take(ctx, "delivery", new(destination)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestReceiptMatchesOriginalOrder(t *testing.T) {
	o := Order{"research-one", "research", "search", "grant", time.Now().UTC().Add(time.Hour)}
	_, hash := encode(o)
	r := Receipt{Digest: hash}
	o.Deadline = o.Deadline.In(time.FixedZone("local", 3600))
	if !r.Matches(o) {
		t.Fatal("same instant did not match")
	}
	for _, change := range []func(*Order){
		func(x *Order) { x.ID += "-two" },
		func(x *Order) { x.To = "delivery" },
		func(x *Order) { x.Kind = "publish" },
		func(x *Order) { x.Input = "other" },
		func(x *Order) { x.Deadline = x.Deadline.Add(time.Second) },
	} {
		altered := o
		change(&altered)
		if r.Matches(altered) {
			t.Fatal("altered order matched")
		}
	}
}
