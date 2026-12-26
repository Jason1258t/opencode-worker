package research

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"forge.local/exchange"
	"forge.local/search"
	"forge.local/worker/office"
)

const Department = "research"
const prefix = "research-"

type route struct {
	binding Binding
	grant   office.ResearchGrant
	input   string
}

type service struct {
	store   *office.Store
	plan    Plan
	members map[string]office.Member
	routes  map[string]route
}

// Reload even between Ready and Run. A previously admitted envelope must
// never run a replacement query or follow a member to a new department.
func (f Files) open() (*service, error) {
	p, cfg, err := f.Load()
	if err != nil {
		return nil, err
	}
	topics, err := p.topics(f.Project)
	m := cfg.Projects[f.Project]
	if err != nil || len(topics) == 0 || m[p.Supervisor].Role != "supervisor" {
		return nil, ErrPlan
	}
	s := &service{plan: p, members: m, routes: make(map[string]route)}
	for subject, b := range topics {
		if m[b.Actor].Role != "researcher" || m[b.Sender].Role != "staff" {
			return nil, ErrPlan
		}
		g := p.grant(b)
		data, _ := json.Marshal([]any{g, m[g.Supervisor], m[g.Sender], m[g.Actor]})
		s.routes[subject] = route{b, g, fmt.Sprintf("%x", sha256.Sum256(data))}
	}
	s.store, err = office.Open(f.Dir, cfg)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (s *service) envelope(o office.Order) (exchange.Order, bool) {
	r, ok := s.routes[o.Subject]
	if !ok || o.Project != s.plan.Project || o.Kind != "research" || !id.MatchString(o.ID) ||
		o.Sender != r.grant.Sender || o.Target != r.grant.Actor ||
		o.SenderRole != s.members[o.Sender] || o.TargetRole != s.members[o.Target] {
		return exchange.Order{}, false
	}
	return exchange.Order{ID: prefix + o.ID, To: Department, Kind: "search", Input: r.input, Deadline: o.Deadline.UTC()}, true
}

// Poll uses issued orders as the outbox. Only a done marker for this exact
// envelope plus the matching local finding can complete an unknown order.
func (f Files) Poll(ctx context.Context, bus *exchange.Bus) error {
	s, err := f.open()
	if err != nil {
		return err
	}
	defer s.store.Close()
	seen := map[string]bool{}
	for _, b := range s.plan.Bindings {
		if seen[b.Actor] {
			continue
		}
		seen[b.Actor] = true
		res, e := s.store.Do(ctx, b.Actor, office.Request{Action: "inbox", Project: f.Project})
		if e != nil {
			return errors.Join(err, e)
		}
		for _, o := range res.Inbox {
			if ctx.Err() != nil {
				return errors.Join(err, ctx.Err())
			}
			if e := s.sync(ctx, bus, o); e != nil {
				err = errors.Join(err, e)
			}
		}
	}
	return err
}

func (s *service) sync(ctx context.Context, bus *exchange.Bus, o office.Order) error {
	msg, ok := s.envelope(o)
	if !ok {
		return nil
	}
	switch o.State {
	case "issued":
		// Keep the exact deadline. Longer orders enter JetStream's window later.
		if left := time.Until(msg.Deadline); left > 0 && left <= 24*time.Hour {
			return bus.Send(ctx, msg)
		}
	case "unknown":
		r, err := bus.Lookup(ctx, msg.ID)
		if err != nil {
			return err
		}
		if !r.Matches(msg) {
			return exchange.ErrConflict
		}
		if r.State == "done" {
			return s.store.ConfirmResearch(ctx, s.routes[o.Subject].grant, o.ID, r.Proof)
		}
	}
	return nil
}

// Resolve the actor through the trusted plan. The message carries neither
// search parameters nor a free-text assignment.
func (s *service) resolve(ctx context.Context, msg exchange.Order) (route, office.Order, error) {
	key, ok := strings.CutPrefix(msg.ID, prefix)
	if !ok || !id.MatchString(key) {
		return route{}, office.Order{}, office.ErrDenied
	}
	for _, r := range s.routes {
		if r.input != msg.Input {
			continue
		}
		res, err := s.store.Do(ctx, r.grant.Actor, office.Request{Action: "show", Project: s.plan.Project, ID: key})
		if err != nil {
			return route{}, office.Order{}, err
		}
		expected, valid := s.envelope(*res.Order)
		msg.Deadline = msg.Deadline.UTC()
		if valid && expected == msg {
			return r, *res.Order, nil
		}
		break
	}
	return route{}, office.Order{}, office.ErrDenied
}

// Ready checks authority before JetStream records uncertainty.
func (f Files) Ready(ctx context.Context, msg exchange.Order) error {
	s, err := f.open()
	if err != nil {
		return err
	}
	defer s.store.Close()
	r, o, err := s.resolve(ctx, msg)
	if err != nil || o.State == "issued" {
		return err
	}
	// A manual run may have won the reservation after publication.
	_, err = s.store.CollectResearch(ctx, r.grant, o.ID, nil)
	return err
}

func (f Files) Run(ctx context.Context, msg exchange.Order) (string, error) {
	return f.process(ctx, msg, true)
}

func (f Files) Lookup(ctx context.Context, msg exchange.Order) (string, error) {
	return f.process(ctx, msg, false)
}

func (f Files) process(ctx context.Context, msg exchange.Order, execute bool) (string, error) {
	s, err := f.open()
	if err != nil {
		return "", err
	}
	defer s.store.Close()
	r, o, err := s.resolve(ctx, msg)
	if err != nil {
		return "", err
	}
	if !execute && o.State == "rejected" {
		return "", exchange.ErrRejected
	}
	var adapter office.Adapter
	if execute {
		engine, e := search.NewSearXNG(s.plan.Endpoint)
		if e != nil {
			return "", ErrPlan
		}
		adapter = r.binding.search(engine)
	}
	finding, err := s.store.CollectResearch(ctx, r.grant, o.ID, adapter)
	return finding.Evidence, err
}

// Check validates the daemon's operator inputs before connecting to JetStream.
func (f Files) Check() error {
	s, err := f.open()
	if err != nil {
		return err
	}
	return s.store.Close()
}
