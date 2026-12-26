package office

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Plan is an operator-controlled allowlist. It must not be built from orders.
type Plan struct {
	Project    string     `json:"project"`
	Supervisor string     `json:"supervisor"`
	Bindings   []Binding  `json:"bindings"`
	Audits     []Audit    `json:"audits"`
	Periodic   []Periodic `json:"periodic,omitempty"`
}

type Binding struct {
	Actor   string `json:"actor"`
	Kind    string `json:"kind"`
	Subject string `json:"subject"`
	Adapter string `json:"adapter"`
}
type Audit struct {
	ID           string `json:"id"`
	Actor        string `json:"actor"`
	EverySeconds int    `json:"everySeconds"`
}

// Job contains no credentials, arbitrary paths, command arguments or session
// transcript. Operation is stable across lookup and process restart.
type Job struct {
	Project, Actor, ID, Kind, Subject, Attempt, Operation string
	Deadline                                              time.Time
}
type Finding struct{ Text, Evidence string }
type Adapter func(context.Context, Job) (Finding, error)
type DispatchResult struct {
	Audits    []string `json:"audits,omitempty"`
	Periodic  []string `json:"periodic,omitempty"`
	Submitted []string `json:"submitted,omitempty"`
	Recovered []string `json:"recovered,omitempty"`
	Unknown   []string `json:"unknown,omitempty"`
}
type bindingKey struct{ actor, kind, subject string }

const dispatchLimit = 32

func (s *Store) validatePlan(principal string, p Plan, adapters map[string]Adapter) (map[bindingKey]Adapter, error) {
	members := s.cfg.Projects[p.Project]
	if principal != p.Supervisor || members[principal].Role != "supervisor" {
		return nil, ErrDenied
	}
	bindings := map[bindingKey]Adapter{}
	for _, b := range p.Bindings {
		k := bindingKey{b.Actor, b.Kind, b.Subject}
		if b.Adapter == "cache-cleanup" && (b.Kind != "cleanup" || !idPattern.MatchString(b.Subject)) ||
			b.Adapter == "order-audit" && b.Kind != "documentation" {
			return nil, ErrInvalid
		}
		if !refPattern.MatchString(b.Subject) || !refPattern.MatchString(b.Adapter) || bindings[k] != nil || adapters[b.Adapter] == nil {
			return nil, ErrInvalid
		}
		var role string
		switch b.Kind {
		case "documentation", "research":
			role = "staff"
		case "cleanup":
			role = "maintenance"
		case "capability":
			role = "environment"
		default:
			return nil, ErrDenied
		}
		if members[b.Actor].Role != role || !s.cfg.Policies[p.Project].permits(b.Kind, b.Subject, "") {
			return nil, ErrDenied
		}
		bindings[k] = adapters[b.Adapter]
	}
	seen := map[string]bool{}
	for _, a := range p.Audits {
		if !idPattern.MatchString(a.ID) || seen[a.ID] || a.EverySeconds < 60 || a.EverySeconds > 30*86400 ||
			bindings[bindingKey{a.Actor, "documentation", a.ID}] == nil {
			return nil, ErrInvalid
		}
		seen[a.ID] = true
	}
	if err := p.validatePeriodic(seen); err != nil {
		return nil, err
	}
	return bindings, nil
}

// Dispatch runs one bounded pass. Only the authenticated supervisor may
// dispatch. The caller must reload the operator policy between passes.
func (s *Store) Dispatch(ctx context.Context, principal string, p Plan, adapters map[string]Adapter) (DispatchResult, error) {
	var result DispatchResult
	if s.reader {
		return result, ErrDenied
	}
	bindings, err := s.validatePlan(principal, p, adapters)
	if err != nil {
		return result, err
	}
	result.Recovered, err = s.recoverReceipts(ctx, p)
	result.Submitted = append(result.Submitted, result.Recovered...)
	if err != nil {
		return result, err
	}
	now := s.now()
	for _, a := range p.Audits {
		period := int64(a.EverySeconds)
		slot := now.Unix() / period
		id := fmt.Sprintf("audit-%x", sha256.Sum256([]byte(fmt.Sprintf("%s/%s/%d/%d", p.Project, a.ID, period, slot))))[:38]
		req := Request{Action: "issue", Project: p.Project, ID: id, Key: id, Kind: "documentation", Target: a.Actor, Subject: a.ID,
			Expected: "Review local order counts and overdue work", Deadline: time.Unix((slot+1)*period, 0).UTC()}
		r, e := s.Do(ctx, principal, req)
		if e != nil {
			return result, e
		}
		if !r.Replay {
			result.Audits = append(result.Audits, id)
		}
	}
	// Persist an unknown receipt before invoking the adapter. If interrupted
	// at any point, a later pass will not call it again.
	pending := p.Periodic
	for range dispatchLimit {
		var job Job
		var adapter Adapter
		var e error
		for len(pending) > 0 && adapter == nil {
			task := pending[0]
			pending = pending[1:]
			job, adapter, e = s.reservePeriodic(ctx, p, task, bindings)
			if e != nil {
				return result, e
			}
			if adapter != nil {
				result.Periodic = append(result.Periodic, job.ID)
			}
		}
		if adapter == nil {
			job, adapter, e = s.reserve(ctx, p, bindings)
			if e != nil {
				return result, e
			}
		}
		if adapter == nil {
			break
		}
		limited, cancel := context.WithDeadline(ctx, job.Deadline)
		var finding Finding
		e = limited.Err()
		if e == nil {
			finding, e = adapter(limited, job)
		}
		if e == nil {
			e = limited.Err()
		}
		cancel()
		if e == nil {
			e = s.recordReceipt(ctx, p, job, finding)
			if e == nil {
				_, e = s.submitFinding(ctx, job, finding)
			} else if !errors.Is(e, ErrInvalid) {
				// Stop admitting work on a journal failure.
				result.Unknown = append(result.Unknown, job.ID)
				return result, e
			}
		}
		if e != nil {
			result.Unknown = append(result.Unknown, job.ID)
			if ctx.Err() != nil {
				return result, ctx.Err()
			}
			continue
		}
		result.Submitted = append(result.Submitted, job.ID)
	}
	return result, nil
}

func (s *Store) reserve(ctx context.Context, p Plan, bindings map[bindingKey]Adapter) (Job, Adapter, error) {
	if len(bindings) == 0 {
		return Job{}, nil, nil
	}
	release, e := s.writeTurn(ctx)
	if e != nil {
		return Job{}, nil, e
	}
	defer release()
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return Job{}, nil, e
	}
	defer tx.Rollback()
	// Do not bypass an unresolved side effect with a fresh order ID. Read-only
	// documentation audits may still run while a maintenance operation is held.
	query := `select o.body from orders o
 where o.project=$1 and (o.body->>'state')='issued'
 and ((o.body->>'kind') not in ('cleanup','capability') or not exists(
 select 1 from orders held where held.project=o.project
 and (held.body->>'kind')=(o.body->>'kind')
 and (held.body->>'subject')=(o.body->>'subject')
 and (held.body->>'state') in ('running','unknown')))`
	args := []any{p.Project}
	if s.pg {
		// Select exactly one authorized, available candidate. A busy higher
		// priority order must not stall unrelated workers or lock the whole inbox.
		allowed, _ := json.Marshal(p.Bindings)
		members, _ := json.Marshal(s.cfg.Projects[p.Project])
		query += `
 and o.sender<>o.recipient and (o.body->>'deadline')::timestamptz > $2
 and (o.body->>'kind' not in ('cleanup','documentation') or o.sender=$3)
 and $4::jsonb->o.sender = o.body::jsonb->'senderRole'
 and $4::jsonb->o.recipient = o.body::jsonb->'targetRole'
 and exists(select from jsonb_array_elements($5::jsonb) b
 where b->>'actor'=o.recipient and b->>'kind'=o.body->>'kind' and b->>'subject'=o.body->>'subject')`
		args = append(args, s.now(), p.Supervisor, string(members), string(allowed))
	}
	query += " order by o.priority desc,o.rowid"
	if s.pg {
		query += " limit 1 for update of o skip locked"
	}
	rows, e := tx.QueryContext(ctx, query, args...)
	if e != nil {
		return Job{}, nil, e
	}
	defer rows.Close()
	var o Order
	var fn Adapter
	for rows.Next() {
		var raw []byte
		if e = rows.Scan(&raw); e != nil {
			return Job{}, nil, e
		}
		o = Order{}
		if e = json.Unmarshal(raw, &o); e != nil {
			return Job{}, nil, e
		}
		members := s.cfg.Projects[p.Project]
		if o.Sender == o.Target || members[o.Target] != o.TargetRole || members[o.Sender] != o.SenderRole || !s.now().Before(o.Deadline) {
			continue
		}
		if (o.Kind == "cleanup" || o.Kind == "documentation") && o.Sender != p.Supervisor {
			continue
		}
		if fn = bindings[bindingKey{o.Target, o.Kind, o.Subject}]; fn != nil {
			break
		}
	}
	if e = errors.Join(rows.Err(), rows.Close()); e != nil || fn == nil {
		return Job{}, nil, e
	}
	x := &session{s, tx, o.Target, o.TargetRole, p.Project, s.now()}
	return x.reserveJob(&o, fn)
}

func (x *session) reserveJob(o *Order, fn Adapter) (Job, Adapter, error) {
	op := fmt.Sprintf("%x", sha256.Sum256([]byte(x.project+"/"+o.ID)))
	for _, action := range []string{"start", "unknown"} {
		if _, e := x.step(Request{ID: o.ID, Action: action, Evidence: op}); e != nil {
			if action == "start" && errors.Is(e, ErrConflict) {
				return Job{}, nil, nil
			}
			return Job{}, nil, e
		}
	}
	if e := x.Commit(); e != nil {
		return Job{}, nil, e
	}
	return Job{x.project, o.Target, o.ID, o.Kind, o.Subject, o.Attempt, op, o.Deadline}, fn, nil
}

func (s *Store) audit(ctx context.Context, j Job) (Finding, error) {
	if j.Kind != "documentation" {
		return Finding{}, ErrDenied
	}
	rows, err := s.db.QueryContext(ctx, "select body from orders where project=$1", j.Project)
	if err != nil {
		return Finding{}, err
	}
	defer rows.Close()
	total, active, overdue, uncertain := 0, 0, 0, 0
	now := s.now()
	for rows.Next() {
		var raw []byte
		if err = rows.Scan(&raw); err != nil {
			return Finding{}, err
		}
		var o Order
		if err = json.Unmarshal(raw, &o); err != nil {
			return Finding{}, err
		}
		if o.ID == j.ID {
			continue
		}
		total++
		switch o.State {
		case "unknown":
			uncertain++
			fallthrough
		case "issued", "running", "submitted":
			active++
			if !now.Before(o.Deadline) {
				overdue++
			}
		}
	}
	if err = rows.Err(); err != nil {
		return Finding{}, err
	}
	text := fmt.Sprintf("orders=%d active=%d overdue=%d unknown=%d", total, active, overdue, uncertain)
	return Finding{text, fmt.Sprintf("audit:%x", sha256.Sum256([]byte(j.Operation+text)))}, nil
}

// LocalAdapters never run an arbitrary command or publish any result.
func (s *Store) LocalAdapters() map[string]Adapter {
	return map[string]Adapter{"order-audit": s.audit, "cache-cleanup": s.cleanup}
}
