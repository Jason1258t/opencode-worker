package dispatch

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/brokertest"
	"forge.local/worker"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
)

// The Worker disappears after JetStream reserves the envelope. Exercise
// Dispatcher.Run's own grant check, not just the preceding Ready check.
type disconnectAfterReady struct {
	*Dispatcher
	src *fixtureSource
}

func (d disconnectAfterReady) Run(ctx context.Context, o exchange.Order) (string, error) {
	d.src.items = nil
	return d.Dispatcher.Run(ctx, o)
}

type observedDeploy struct {
	delivery.Directory
	writes    atomic.Int32
	offline   atomic.Bool
	loseReply bool
}

func (a *observedDeploy) Inspect(ctx context.Context, r delivery.Request) (string, error) {
	if a.offline.Load() {
		return "", worker.ErrForbidden
	}
	return a.Directory.Inspect(ctx, r)
}
func (a *observedDeploy) Apply(ctx context.Context, r delivery.Request, data []byte) error {
	a.writes.Add(1)
	if err := a.Directory.Apply(ctx, r, data); err != nil {
		return err
	}
	if a.loseReply {
		a.offline.Store(true)
		return context.DeadlineExceeded
	}
	return nil
}

// Ensure two consumers both pass the pending check before either can start.
type concurrentSource struct {
	*fixtureSource
	arrived chan struct{}
	release chan struct{}
}

func (s concurrentSource) Artifact(ctx context.Context, id string) (worker.File, error) {
	select {
	case s.arrived <- struct{}{}:
	case <-ctx.Done():
		return worker.File{}, ctx.Err()
	}
	select {
	case <-s.release:
		return s.fixtureSource.Artifact(ctx, id)
	case <-ctx.Done():
		return worker.File{}, ctx.Err()
	}
}

type wrongEnvelope struct{ Broker }

func (b wrongEnvelope) Lookup(ctx context.Context, id string) (exchange.Receipt, error) {
	r, err := b.Broker.Lookup(ctx, id)
	r.Digest = hash([]byte("other"))
	return r, err
}

func TestRecoverReservedDelivery(t *testing.T) {
	for _, mode := range []string{"before-delivery", "pending-local", "lost-reply"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			nc, restart := brokertest.Start(t)
			ctx, cancel := context.WithTimeout(t.Context(), 70*time.Second)
			defer cancel()
			bus, err := exchange.Open(ctx, nc, "site", "delivery")
			check(t, err)
			d, src, path, open := fixture(t)
			_, ship := ids("run1")
			check(t, d.Poll(ctx, bus))
			items := src.items
			deploy := &observedDeploy{loseReply: mode == "lost-reply"}
			d.service.Adapters["deploy"] = deploy
			var dst exchange.Destination = d
			switch mode {
			case "before-delivery":
				dst = disconnectAfterReady{d, src}
			case "pending-local":
				deploy.offline.Store(true)
			}
			if err = bus.Take(ctx, "delivery", dst); !errors.Is(err, exchange.ErrUncertain) {
				t.Fatal(err)
			}
			check(t, d.store.Close())
			d = open()
			d.service.Adapters["deploy"] = deploy
			bus, err = exchange.Open(ctx, restart(), "site", "delivery")
			check(t, err)
			r, err := bus.Lookup(ctx, ship)
			check(t, err)
			if r.State != "unknown" {
				t.Fatal(r)
			}
			record, err := d.service.Status("site", "run1")
			check(t, err)
			if mode == "before-delivery" {
				if record.Delivery != nil || len(record.Receipts) != 0 {
					t.Fatal("unexpected delivery")
				}
			} else {
				want := "pending"
				if mode == "lost-reply" {
					want = "unknown"
				}
				if record.Delivery == nil || record.Delivery.ID != ship || len(record.Receipts) != 1 || record.Receipts[0].Status != want {
					t.Fatal(record.Receipts)
				}
			}

			if mode == "lost-reply" {
				// Even with a renewed grant and the destination unavailable,
				// recovery must never call Apply for an unresolved effect.
				check(t, d.Poll(ctx, bus))
				check(t, d.Poll(ctx, bus))
				if deploy.writes.Load() != 1 {
					t.Fatal("unknown write repeated")
				}
				deploy.offline.Store(false)
			} else {
				deploy.offline.Store(false)
				src.items = nil
				check(t, d.Poll(ctx, bus))
				if err = d.sync(ctx, bus, ship, true); !errors.Is(err, delivery.ErrDenied) {
					t.Fatal("stale active flag authorized launch", err)
				}
				src.items = items
				if err = d.Poll(ctx, wrongEnvelope{bus}); !errors.Is(err, exchange.ErrConflict) {
					t.Fatal("wrong envelope", err)
				}
				src.items[0].DeliveryID = "other"
				if err = d.sync(ctx, bus, ship, true); !errors.Is(err, delivery.ErrDenied) {
					t.Fatal("changed plan", err)
				}
				src.items[0].DeliveryID = d.identity
				data := src.file.Data
				src.file.Data = []byte("tampered")
				if err = d.sync(ctx, bus, ship, true); !errors.Is(err, delivery.ErrDenied) {
					t.Fatal("changed artifact", err)
				}
				src.file.Data = data
				if deploy.writes.Load() != 0 {
					t.Fatal("unauthorized recovery")
				}

				if mode == "before-delivery" {
					barrier := concurrentSource{src, make(chan struct{}, 2), make(chan struct{})}
					other := open()
					other.service.Adapters["deploy"] = deploy
					d.source, other.source = barrier, barrier
					results := make(chan error, 2)
					for _, consumer := range []*Dispatcher{d, other} {
						go func() { results <- consumer.sync(ctx, bus, ship, true) }()
					}
					for range 2 {
						select {
						case <-barrier.arrived:
						case err := <-results:
							t.Fatal("consumer returned before concurrent recovery", err)
						case <-time.After(5 * time.Second):
							t.Fatal("consumers never reached delivery")
						}
					}
					close(barrier.release)
					for range 2 {
						check(t, <-results)
					}
					d.source = src
				} else {
					check(t, d.Poll(ctx, bus))
				}
			}

			data, err := os.ReadFile(path)
			check(t, err)
			if string(data) != string(src.file.Data) || deploy.writes.Load() != 1 {
				t.Fatal("missing or repeated write")
			}
			// The NAKed message returns after the broker's retry delay.
			// Worker completion may already have withdrawn its active grant.
			src.items = nil
			check(t, bus.Take(ctx, "delivery", d))
			check(t, d.Poll(ctx, bus))
			check(t, d.Poll(ctx, bus))
			o, err := d.step(ctx, "release", ship, "show", office.Request{})
			check(t, err)
			r, err = bus.Lookup(ctx, ship)
			check(t, err)
			if r.State != "done" || r.Proof == "" || o.State != "approved" || len(o.History) != 5 || o.History[3].Evidence != r.Proof || deploy.writes.Load() != 1 {
				t.Fatal("redelivery failed to reconcile one effect", o.State, r)
			}
		})
	}
}

func TestApprovedOrderCannotRecreateMissingJournal(t *testing.T) {
	d, _, _, _ := fixture(t)
	q := new(queue)
	check(t, d.Poll(t.Context(), q))
	check(t, os.Rename(d.service.StateDir, d.service.StateDir+".offline"))
	if err := d.Poll(t.Context(), q); !errors.Is(err, os.ErrNotExist) || len(q.sent) != 1 {
		t.Fatal("recreated approval", err)
	}
	if _, err := d.service.Status("site", "run1"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}
