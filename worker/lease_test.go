package worker

import (
	"context"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
)

type leasePort struct {
	ts.Execution
	writes []ts.Write
	read   int
	reply  func(int) (ts.Resolution, error)
}

func (l *leasePort) Renew(_ context.Context, w ts.Write, g ts.Grant) (ts.Grant, error) {
	l.writes = append(l.writes, w)
	if len(l.writes) == 1 {
		return ts.Grant{}, ts.ErrUnknown
	}
	g.ValidUntil = g.ValidUntil.Add(time.Minute)
	return g, nil
}
func (l *leasePort) Lookup(_ context.Context, _ ts.Key, _ uint64, _ string) (ts.Resolution, error) {
	l.read++
	return l.reply(l.read)
}

func TestLeaseReconciliation(t *testing.T) {
	g := ts.Grant{Claim: ts.Claim{WorkerID: "home", AttemptID: "one", Generation: 4}, Fence: "bound", ValidUntil: time.Now().Add(time.Minute)}
	for _, mode := range []string{"lost", "no_effect", "lost_read", "other_fence", "generation", "expired", "finished"} {
		t.Run(mode, func(t *testing.T) {
			port := &leasePort{reply: func(n int) (ts.Resolution, error) {
				next := g
				next.ValidUntil = g.ValidUntil.Add(time.Minute)
				switch mode {
				case "no_effect":
					next = g
				case "lost_read":
					if n == 1 {
						return ts.Resolution{}, ts.ErrUnavailable
					}
				case "other_fence":
					next.Fence = "unexpected"
				case "generation":
					next.Generation++
				case "expired":
					next.ValidUntil = time.Now()
				case "finished":
					return ts.Resolution{Status: "finished"}, nil
				}
				return ts.Resolution{Status: "active", Grant: &next}, nil
			}}
			next, ok := extend(t.Context(), port, g)
			if ok != (mode == "lost" || mode == "lost_read" || mode == "no_effect") || ok && !next.ValidUntil.After(g.ValidUntil) {
				t.Fatal(next, ok)
			}
			if mode == "no_effect" {
				if len(port.writes) != 2 || port.writes[0] != port.writes[1] {
					t.Fatal(port.writes)
				}
			} else if len(port.writes) != 1 {
				t.Fatal(port.writes)
			}
		})
	}
	if keepGrant(t.Context(), nil, ts.Grant{ValidUntil: time.Now()}) {
		t.Fatal("expired lease")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if !keepGrant(ctx, nil, g) {
		t.Fatal("normal stop reported as lease failure")
	}
}
