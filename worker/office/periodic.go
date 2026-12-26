package office

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Periodic references an already authorized binding. A schedule cannot
// supply an adapter, a command, a path or a destination.
type Periodic struct {
	ID           string `json:"id"`
	Actor        string `json:"actor"`
	Kind         string `json:"kind"`
	Subject      string `json:"subject"`
	EverySeconds int    `json:"everySeconds"`
}

func (p Plan) validatePeriodic(ids map[string]bool) error {
	if len(p.Periodic) > dispatchLimit {
		return ErrInvalid
	}
	used := map[string]bool{}
	for _, a := range p.Audits {
		used["documentation/"+a.ID] = true
	}
	for _, task := range p.Periodic {
		resource := task.Kind + "/" + task.Subject
		if !idPattern.MatchString(task.ID) || ids[task.ID] || used[resource] ||
			task.EverySeconds < 60 || task.EverySeconds > 30*86400 {
			return ErrInvalid
		}
		name := p.adapterFor(Job{Actor: task.Actor, Kind: task.Kind, Subject: task.Subject})
		if !(task.Kind == "documentation" && name == "order-audit" ||
			task.Kind == "cleanup" && name == "cache-cleanup") {
			return ErrDenied
		}
		ids[task.ID], used[resource] = true, true
	}
	return nil
}

// The ledger is the clock for a resource. The prefix deliberately excludes
// schedule label, employee and interval. Fixed-width seconds keep the latest
// admission first in a reverse primary-key scan, even after a clock rollback.
func periodicPrefix(project, kind, subject string) string {
	sum := sha256.Sum256([]byte(project + "/" + kind + "/" + subject))
	return fmt.Sprintf("periodic-%x-", sum[:16])
}

func (s *Store) reservePeriodic(ctx context.Context, p Plan, task Periodic, bindings map[bindingKey]Adapter) (Job, Adapter, error) {
	fn := bindings[bindingKey{task.Actor, task.Kind, task.Subject}]
	if fn == nil {
		return Job{}, nil, ErrDenied
	}
	release, err := s.writeTurn(ctx)
	if err != nil {
		return Job{}, nil, err
	}
	defer release()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Job{}, nil, err
	}
	defer tx.Rollback()
	x := &session{s, tx, p.Supervisor, s.cfg.Projects[p.Project][p.Supervisor], p.Project, time.Time{}}
	prefix := periodicPrefix(p.Project, task.Kind, task.Subject)
	if err := x.resource(prefix); err != nil {
		return Job{}, nil, err
	}
	x.at = s.now().UTC()
	period := time.Duration(task.EverySeconds) * time.Second
	var raw []byte
	err = tx.QueryRowContext(ctx, `select body from orders
 where project=$1 and id between $2 and $3 and (body->>'kind')=$4 and (body->>'subject')=$5
 order by id desc limit 1`, p.Project, prefix, prefix+"ffffffffffffffff", task.Kind, task.Subject).Scan(&raw)
	if err == nil {
		var last Order
		if json.Unmarshal(raw, &last) != nil || last.Project != p.Project || last.Kind != task.Kind ||
			last.Subject != task.Subject || len(last.History) < 3 {
			return Job{}, nil, ErrInvalid
		}
		// Respect both the previous deadline and the new interval. Never
		// catch up by issuing a burst after downtime or late reconciliation.
		if last.State == "unknown" || last.State == "running" {
			return Job{}, nil, nil
		}
		if len(last.History) < 4 || last.History[3].State != "submitted" {
			return Job{}, nil, ErrInvalid
		}
		if x.at.Before(last.Deadline) || x.at.Before(last.History[3].At.Add(period)) {
			return Job{}, nil, nil
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return Job{}, nil, err
	}
	expected := "Review local order counts and overdue work"
	if task.Kind == "cleanup" {
		expected = "Remove eligible disposable office cache entries and report results"
	}
	// Issue and reserve together. A crash cannot leave a queued periodic
	// action for a later plan which has revoked the schedule.
	o, err := x.issue(Request{
		ID: fmt.Sprintf("%s%016x", prefix, x.at.Unix()), Kind: task.Kind, Subject: task.Subject,
		Target: task.Actor, Deadline: x.at.Add(period), Expected: expected + " (" + task.ID + ")",
	})
	if err != nil {
		return Job{}, nil, err
	}
	x.actor, x.member = o.Target, o.TargetRole
	return x.reserveJob(o, fn)
}
