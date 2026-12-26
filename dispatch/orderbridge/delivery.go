// Package orderbridge binds trusted worker service decisions to broker
// messages. No paths, actions, identities or policies are accepted from NATS.
package orderbridge

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"

	"forge.local/exchange"
	"forge.local/worker/delivery"
)

// Resolve must recheck the caller's authority and load an approved order
// from the trusted service. A missing grant never implies permission.
type Grant struct {
	Profile       delivery.Profile
	Order         delivery.DeliveryOrder
	Source, Actor string
}

type Destination struct {
	Project string
	Service delivery.Service
	Resolve func(context.Context, string) (Grant, error)
}

func (d Destination) Run(ctx context.Context, o exchange.Order) (string, error) {
	return d.apply(ctx, o, false)
}
func (d Destination) Lookup(ctx context.Context, o exchange.Order) (string, error) {
	return d.apply(ctx, o, true)
}

func (d Destination) apply(ctx context.Context, o exchange.Order, inspect bool) (string, error) {
	if o.To != "delivery" || o.Kind != "publish" || d.Resolve == nil || d.Project == "" {
		return "", delivery.ErrDenied
	}
	g, err := d.Resolve(ctx, o.ID)
	if err != nil {
		return "", err
	}
	if g.Order.ProjectID != d.Project || g.Profile.ProjectID != d.Project || g.Order.ID != o.ID || g.Order.SHA256 != o.Input || !g.Order.ExpiresAt.Equal(o.Deadline) {
		return "", delivery.ErrDenied
	}
	var r delivery.Record
	if inspect {
		r, err = d.Service.Reconcile(ctx, g.Profile, g.Order, g.Actor)
	} else {
		r, err = d.Service.Deliver(ctx, g.Profile, g.Order, g.Actor, g.Source)
	}
	if err != nil {
		return "", err
	}
	if len(r.Receipts) == 0 || len(r.Receipts) != len(g.Profile.Steps) {
		return "", exchange.ErrUncertain
	}
	for _, proof := range r.Receipts {
		if proof.Status != "confirmed" || proof.Evidence == "" {
			return "", exchange.ErrUncertain
		}
	}
	evidence, err := json.Marshal(r.Receipts)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(evidence)), nil
}
