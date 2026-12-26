// Package dispatch connects Office acceptance to delivery without giving the
// broker authority to choose an actor, a destination or a package.
package dispatch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"forge.local/dispatch/orderbridge"
	"forge.local/exchange"
	"forge.local/worker"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
)

type Source interface {
	Pending(context.Context, string) ([]worker.DeliveryCandidate, error)
	Artifact(context.Context, string) (worker.File, error)
}
type Broker interface {
	Send(context.Context, exchange.Order) error
	Lookup(context.Context, string) (exchange.Receipt, error)
}
type Policy struct {
	Project     string `json:"project"`
	Contractor  string `json:"contractor"`
	Destination string `json:"destination"`
	// Automatic approval is the default for an enabled, trusted profile.
	ManualApproval    bool   `json:"manualApproval,omitempty"`
	ContractorProfile string `json:"contractorProfile,omitempty"`
}
type Dispatcher struct {
	policy   Policy
	profile  delivery.Profile
	identity string
	gate     *delivery.Gate
	source   Source
	store    *office.Store
	service  delivery.Service
}

func New(p Policy, roster office.Config, profile delivery.Profile, state string, source Source, store *office.Store) (*Dispatcher, error) {
	gate, err := delivery.NewGate(state, profile)
	if err != nil {
		return nil, err
	}
	members := roster.Projects[p.Project]
	if p.Project != profile.ProjectID || members[p.Contractor].Role != "contractor" || members[profile.Reviewer].Role != "acceptance" || members[profile.Publisher].Role != "delivery" ||
		!slices.Contains(roster.Policies[p.Project].Destinations, p.Destination) || source == nil || store == nil {
		return nil, delivery.ErrDenied
	}
	if p.ContractorProfile != "" && !validDigest(p.ContractorProfile) {
		return nil, delivery.ErrDenied
	}
	return &Dispatcher{
		policy: p, profile: profile, identity: gate.Identity(), gate: gate, source: source, store: store,
		service: delivery.Service{StateDir: state, Adapters: delivery.ChainAdapters(profile)},
	}, nil
}

// RemoteChain identifies plans that need a network budget for publication.
func (d *Dispatcher) RemoteChain() bool { return d.profile.RemoteChain() }

func validDigest(s string) bool {
	digest, err := hex.DecodeString(s)
	return err == nil && len(digest) == sha256.Size && s == strings.ToLower(s)
}
func hash(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }
func ids(attempt string) (string, string) {
	suffix := hash([]byte(attempt))[:40]
	return delivery.OfficeReviewID(attempt), "ship-" + suffix
}
func (d *Dispatcher) step(ctx context.Context, actor, id, action string, r office.Request) (*office.Order, error) {
	r.Project = d.policy.Project
	r.ID = id
	r.Action = action
	if action != "show" {
		r.Key = id + "-" + action
	}
	result, err := d.store.Do(ctx, actor, r)
	if err != nil {
		return nil, err
	}
	if result.Order == nil {
		return nil, office.ErrInvalid
	}
	return result.Order, nil
}
func (d *Dispatcher) valid(c worker.DeliveryCandidate) bool {
	return validDigest(c.ProfileID) && validDigest(c.SHA256) && (d.policy.ContractorProfile == "" || d.policy.ContractorProfile == c.ProfileID) && c.ProjectID == d.policy.Project && c.DeliveryID == d.identity && c.TaskID != "" && c.AttemptID != "" && time.Now().Before(c.Due) &&
		(d.profile.Patch == nil || d.profile.Patch.BaseCommit == c.BaseCommit)
}
func (d *Dispatcher) snapshot(ctx context.Context, c worker.DeliveryCandidate, path string) error {
	f, err := d.source.Artifact(ctx, c.ArtifactID)
	if err != nil {
		return err
	}
	if f.Meta.ProjectID != c.ProjectID || f.Meta.ArtifactID != c.ArtifactID || f.Meta.SHA256 != c.SHA256 || f.Meta.SizeBytes != int64(len(f.Data)) || hash(f.Data) != c.SHA256 {
		return delivery.ErrDenied
	}
	return os.WriteFile(path, f.Data, 0600)
}
func (d *Dispatcher) prepare(ctx context.Context, c worker.DeliveryCandidate, dir string) error {
	if !d.valid(c) {
		return delivery.ErrDenied
	}
	p, err := d.profile.ForVerified(c.AttemptID, c.BaseCommit, c.Tree)
	if err != nil {
		return err
	}
	verify, ship := ids(c.AttemptID)
	links := office.Request{Task: c.TaskID, Attempt: c.AttemptID, Subject: c.SHA256, Deadline: c.Due.UTC()}
	request := links
	request.Kind, request.Target, request.Expected = "acceptance", p.Reviewer, "Verify the Worker report and the pinned delivery policy "+d.identity
	a, err := d.step(ctx, d.policy.Contractor, verify, "issue", request)
	if err != nil {
		return err
	}
	review := delivery.AcceptanceOrder{Order: delivery.Order{ID: c.AttemptID, ProjectID: c.ProjectID, Owner: p.Reviewer, ExpiresAt: links.Deadline, SHA256: c.SHA256}, TaskID: c.TaskID, AttemptID: c.AttemptID}
	if !d.matchesAcceptance(a, review) {
		return delivery.ErrDenied
	}
	if a.State == "rejected" || a.State == "cancelled" || a.State == "denied" {
		return errReviewClosed
	}
	if a.State == "issued" {
		a, err = d.step(ctx, p.Reviewer, verify, "start", office.Request{})
		if err != nil {
			return err
		}
	}
	if a.State == "running" || a.State == "submitted" || a.State == "approved" {
		path := filepath.Join(dir, ship)
		if err = d.snapshot(ctx, c, path); err != nil {
			return err
		}

		reason := "Worker verification passed and package digest matched"
		if d.profile.Chain != nil {
			reason = "Pinned working branch base and independently verified Git tree matched"
		} else if p.Patch != nil {
			reason = "Pinned base, changed paths and file digests verified"
		}
		// Submit follows a durable Review. Recreating a lost journal here
		// would make an already executed order appear unstarted on recovery.
		if a.State != "running" {
			if _, err := d.service.Status(c.ProjectID, c.AttemptID); err != nil {
				return err
			}
		}
		record, err := d.service.Review(p, review, p.Reviewer, path, true, reason)
		if err != nil {
			return err
		}
		if !record.Decision.Accepted || (d.profile.Patch != nil || d.profile.Chain != nil) && (record.Decision.Proof == nil || record.Decision.Proof.BaseCommit != c.BaseCommit || record.Decision.Proof.Tree != c.Tree) {
			return delivery.ErrDenied
		}
		if a.State == "running" {
			a, err = d.step(ctx, p.Reviewer, verify, "submit", office.Request{Verdict: "pass", Evidence: c.AttemptID, Text: reason})
			if err != nil {
				return err
			}
		}
	}
	if a.Verdict != "pass" {
		return office.ErrDenied
	}
	if a.State == "submitted" {
		if d.policy.ManualApproval {
			return nil
		}
		a, err = d.step(ctx, d.policy.Contractor, verify, "approve", office.Request{})
		if err != nil {
			return err
		}
	}
	if a.State != "approved" {
		return office.ErrDenied
	}
	request = links
	request.Kind, request.Target, request.Parent, request.Destination = "delivery", p.Publisher, verify, d.policy.Destination
	request.Expected = "Confirm all receipts for " + d.identity
	o, err := d.step(ctx, p.Reviewer, ship, "issue", request)
	if err != nil {
		return err
	}
	if o.State == "issued" {
		o, err = d.step(ctx, p.Publisher, ship, "start", office.Request{})
		if err != nil {
			return err
		}
	}
	if o.State == "running" {
		_, err = d.step(ctx, p.Publisher, ship, "unknown", office.Request{Evidence: ship})
	}
	return err
}

// Resolve the complete authority locally, including the original acceptance.
// Submitted delivery orders may only be inspected.
func (d *Dispatcher) grant(ctx context.Context, id string) (orderbridge.Grant, error) {
	var zero orderbridge.Grant
	p := d.profile
	o, err := d.step(ctx, p.Publisher, id, "show", office.Request{})
	if err != nil {
		return zero, err
	}
	verify, ship := ids(o.Attempt)
	if o.ID != ship || id != ship || o.Parent != verify || o.Kind != "delivery" || o.Project != p.ProjectID || o.Target != p.Publisher || o.Sender != p.Reviewer ||
		o.Destination != d.policy.Destination || o.Expected != "Confirm all receipts for "+d.identity || (o.State != "unknown" && o.State != "submitted") {
		return zero, delivery.ErrDenied
	}
	a, err := d.step(ctx, p.Reviewer, verify, "show", office.Request{})
	if err != nil {
		return zero, err
	}
	if a.ID != verify || a.Project != p.ProjectID || a.Kind != "acceptance" || a.State != "approved" || a.Verdict != "pass" || a.Subject != o.Subject || a.Task != o.Task || a.Attempt != o.Attempt || a.Sender != d.policy.Contractor || a.Target != p.Reviewer || !a.Deadline.Equal(o.Deadline) || a.Expected != "Verify the Worker report and the pinned delivery policy "+d.identity {
		return zero, delivery.ErrDenied
	}
	record, err := d.service.Status(o.Project, o.Attempt)
	if err != nil {
		return zero, err
	}
	decision := record.Decision
	if record.Closure != nil || !decision.Accepted || decision.Order.ID != o.Attempt || decision.Order.TaskID != o.Task || decision.Order.AttemptID != o.Attempt ||
		decision.Order.ProjectID != o.Project || decision.Order.SHA256 != o.Subject || !decision.Order.ExpiresAt.Equal(o.Deadline) {
		return zero, delivery.ErrDenied
	}
	var base, tree string
	if proof := decision.Proof; proof != nil {
		base, tree = proof.BaseCommit, proof.Tree
	}
	p, err = p.ForVerified(o.Attempt, base, tree)
	if err != nil {
		return zero, err
	}
	order := delivery.DeliveryOrder{Order: delivery.Order{ID: id, ProjectID: o.Project, Owner: o.Target, SHA256: o.Subject, ExpiresAt: o.Deadline.UTC()}, AcceptanceID: o.Attempt}
	for _, step := range p.Steps {
		order.Actions = append(order.Actions, step.Kind)
	}
	return orderbridge.Grant{Profile: p, Order: order, Actor: p.Publisher}, nil
}

func message(o delivery.DeliveryOrder) exchange.Order {
	return exchange.Order{ID: o.ID, To: "delivery", Kind: "publish", Input: o.SHA256, Deadline: o.ExpiresAt}
}
func (d *Dispatcher) bridge() orderbridge.Destination {
	return orderbridge.Destination{Project: d.policy.Project, Service: d.service, Resolve: d.grant}
}

func (d *Dispatcher) Lookup(ctx context.Context, o exchange.Order) (string, error) {
	return d.bridge().Lookup(ctx, o)
}

// A transiently offline Worker must not turn a queued, unstarted delivery
// into an unknown external effect.
func (d *Dispatcher) Ready(ctx context.Context, o exchange.Order) error {
	_, _, err := d.activeGrant(ctx, o)
	return err
}
func (d *Dispatcher) activeGrant(ctx context.Context, o exchange.Order) (orderbridge.Grant, worker.DeliveryCandidate, error) {
	id := o.ID
	g, err := d.grant(ctx, id)
	if err != nil {
		return g, worker.DeliveryCandidate{}, err
	}
	if o.Kind != "publish" || o.To != "delivery" || o.Input != g.Order.SHA256 || !o.Deadline.Equal(g.Order.ExpiresAt) {
		return g, worker.DeliveryCandidate{}, delivery.ErrDenied
	}
	order, err := d.step(ctx, g.Actor, id, "show", office.Request{})
	if err != nil || order.State != "unknown" {
		return g, worker.DeliveryCandidate{}, delivery.ErrDenied
	}
	list, err := d.source.Pending(ctx, d.policy.Project)
	if err != nil {
		return g, worker.DeliveryCandidate{}, err
	}
	for _, c := range list {
		if !d.valid(c) || c.TaskID != order.Task || c.AttemptID != order.Attempt || c.SHA256 != order.Subject || !c.Due.Equal(order.Deadline) {
			continue
		}
		if d.profile.Chain != nil || d.profile.Patch != nil {
			r, e := d.service.Status(c.ProjectID, c.AttemptID)
			proof := r.Decision.Proof
			if e != nil || proof == nil || proof.Tree != c.Tree || proof.BaseCommit != c.BaseCommit {
				return g, worker.DeliveryCandidate{}, delivery.ErrDenied
			}
		}
		return g, c, nil
	}
	return g, worker.DeliveryCandidate{}, delivery.ErrDenied
}
func (d *Dispatcher) Run(ctx context.Context, o exchange.Order) (string, error) {
	b := d.bridge()
	dir, err := os.MkdirTemp("", "forge-delivery-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	b.Resolve = func(ctx context.Context, id string) (orderbridge.Grant, error) {
		g, c, err := d.activeGrant(ctx, o)
		if err != nil {
			return g, err
		}
		if err = d.snapshot(ctx, c, filepath.Join(dir, id)); err != nil {
			return g, err
		}
		for i, step := range g.Profile.Steps {
			if step.Kind == "deploy" && step.Target != d.profile.Steps[i].Target {
				if err = worker.Private(filepath.Dir(step.Target), os.ModeDir); err != nil {
					return g, err
				}
				if err = os.Mkdir(step.Target, 0700); err != nil && !os.IsExist(err) {
					return g, err
				}
				if err = worker.Private(step.Target, os.ModeDir); err != nil {
					return g, err
				}
			}
		}
		g.Source = filepath.Join(dir, id)
		return g, nil
	}
	return b.Run(ctx, o)
}

// A broker reservation precedes Run. The original verified journal can
// therefore have no delivery yet, or a confirmed prefix followed by pending
// steps. Neither case authorizes a write by itself. Run rechecks the live
// grant and artifact, and Service serializes competing deliveries under its
// journal lock. An unknown step is for read-only reconciliation on redelivery.
func (d *Dispatcher) resume(ctx context.Context, g orderbridge.Grant, o exchange.Order) error {
	record, err := d.service.Status(g.Order.ProjectID, g.Order.AcceptanceID)
	if err != nil {
		return err
	}
	if record.Delivery == nil {
		if len(record.Receipts) != 0 {
			return delivery.ErrConflict
		}
	} else {
		if record.Delivery.ID != o.ID || len(record.Receipts) != len(g.Profile.Steps) {
			return delivery.ErrConflict
		}
		pending := false
		for _, rec := range record.Receipts {
			if rec.Status != "confirmed" {
				pending = rec.Status == "pending"
				break
			}
		}
		if !pending {
			return nil
		}
	}
	// Use the journal owner's validation of the plan, operation IDs, and
	// dependency order. A competing consumer may already have finished.
	complete, err := d.gate.Check(ctx, g.Order.ProjectID, record.Decision.Order.TaskID, g.Order.AcceptanceID, o.Input)
	if err != nil || complete != nil {
		return err
	}
	work, cancel := context.WithDeadline(ctx, o.Deadline)
	defer cancel()
	_, err = d.Run(work, o)
	return err
}

// The Office unknown transition is the durable outbox. A broker receipt is
// insufficient by itself: reconcile the actual destinations before approval.
func (d *Dispatcher) sync(ctx context.Context, bus Broker, id string, active bool) error {
	g, err := d.grant(ctx, id)
	if err != nil {
		return err
	}
	o := message(g.Order)
	if active && time.Now().Before(o.Deadline) {
		if err = bus.Send(ctx, o); err != nil {
			return err
		}
	}
	r, err := bus.Lookup(ctx, id)
	if err != nil {
		return err
	}
	if (r.State == "unknown" || r.State == "done") && !r.Matches(o) {
		return exchange.ErrConflict
	}
	if r.State == "unknown" && active && time.Now().Before(o.Deadline) {
		if r.Proof != "" {
			return exchange.ErrConflict
		}
		return d.resume(ctx, g, o)
	}
	if r.State != "done" {
		return nil
	}
	proof, err := d.Lookup(ctx, o)
	if err != nil {
		return err
	}
	if proof != r.Proof {
		return exchange.ErrConflict
	}
	submitted, err := d.step(ctx, g.Actor, id, "reconcile", office.Request{Evidence: proof, Text: "Delivery receipts verified against destinations"})
	if err != nil {
		return err
	}
	if submitted.State == "submitted" {
		_, err = d.step(ctx, d.profile.Reviewer, id, "approve", office.Request{})
	}
	return err
}

func (d *Dispatcher) Poll(ctx context.Context, bus Broker) error {
	closedErr := d.closeUnapproved(ctx)
	active := make(map[string]bool)
	list, err := d.source.Pending(ctx, d.policy.Project)
	if err == nil && len(list) > 0 {
		dir, e := os.MkdirTemp("", "forge-review-")
		if e != nil {
			return e
		}
		defer os.RemoveAll(dir)
		for _, c := range list {
			if e := d.prepare(ctx, c, dir); errors.Is(e, errReviewClosed) {
				continue
			} else if e != nil {
				err = errors.Join(err, e)
			} else {
				_, id := ids(c.AttemptID)
				active[id] = true
			}
		}
	}
	err = errors.Join(closedErr, err)
	ids, e := d.store.PendingDeliveries(ctx, d.policy.Project, d.profile.Publisher)
	if e != nil {
		return errors.Join(err, e)
	}
	for _, id := range ids {
		if strings.HasPrefix(id, "ship-") {
			err = errors.Join(err, d.sync(ctx, bus, id, active[id]))
		}
	}
	return err
}
