package tasksqlite

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	t "forge.local/contracts/taskservice/v1"
	"time"
)

const lease = time.Minute

func (s *Store) authorized(w t.Write, c t.Claim) bool {
	return w.ActorID == c.WorkerID && (s.owner == "" || s.owner == c.WorkerID) && id.MatchString(c.AttemptID) && id.MatchString(c.WorkerID)
}
func (s *Store) Acquire(ctx context.Context, w t.Write, claim t.Claim) (t.Grant, error) {
	if !s.authorized(w, claim) {
		return t.Grant{}, t.ErrState
	}
	return write(ctx, s, w, []any{"acquire", claim}, func(tx *sql.Tx) (g t.Grant, e error) {
		c, e := load(tx, claim.ProjectID)
		if e != nil {
			return
		}
		v, ok := c[claim.TaskID]
		if !ok {
			return g, t.ErrNotFound
		}
		if v.Revision != claim.ExpectedRevision {
			return g, t.ErrConflict
		}
		if v.Status != "queued" || v.Generation != claim.Generation || !c.ready(v) {
			return g, t.ErrState
		}
		g = t.Grant{Claim: claim, Fence: rand.Text(), ValidUntil: time.Now().UTC().Add(lease)}
		b, _ := json.Marshal(g)
		r, e := tx.Exec("INSERT OR IGNORE INTO grants VALUES(?,?,NULL)", g.AttemptID, b)
		if e != nil {
			return t.Grant{}, e
		}
		if n, _ := r.RowsAffected(); n != 1 {
			return t.Grant{}, t.ErrState
		}
		v.Status = "running"
		v.Revision++
		return g, c.persist(tx, v, false)
	})
}

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readGrant(ctx context.Context, q queryer, attempt string) (g t.Grant, o *t.Outcome, e error) {
	var data, end []byte
	e = q.QueryRowContext(ctx, "SELECT data,outcome FROM grants WHERE attempt=?", attempt).Scan(&data, &end)
	if e != nil {
		return
	}
	if e = json.Unmarshal(data, &g); e == nil && end != nil {
		e = json.Unmarshal(end, &o)
	}
	return
}
func check(ctx context.Context, tx *sql.Tx, g t.Grant) error {
	actual, o, e := readGrant(ctx, tx, g.AttemptID)
	if e != nil && !errors.Is(e, sql.ErrNoRows) {
		return e
	}
	if actual.Claim != g.Claim || actual.Fence != g.Fence || !actual.ValidUntil.Equal(g.ValidUntil) || !time.Now().Before(actual.ValidUntil) || o != nil {
		return t.ErrState
	}
	return nil
}
func (s *Store) Renew(ctx context.Context, w t.Write, g t.Grant) (t.Grant, error) {
	if !s.authorized(w, g.Claim) {
		return t.Grant{}, t.ErrState
	}
	return write(ctx, s, w, []any{"renew", g}, func(tx *sql.Tx) (t.Grant, error) {
		if e := check(ctx, tx, g); e != nil {
			return t.Grant{}, e
		}
		g.ValidUntil = time.Now().UTC().Add(lease)
		b, _ := json.Marshal(g)
		_, e := tx.Exec("UPDATE grants SET data=? WHERE attempt=?", b, g.AttemptID)
		return g, e
	})
}
func (s *Store) Finish(ctx context.Context, w t.Write, g t.Grant, o t.Outcome) (t.Task, error) {
	if !s.authorized(w, g.Claim) {
		return t.Task{}, t.ErrState
	}
	return write(ctx, s, w, []any{"finish", g, o}, func(tx *sql.Tx) (v t.Task, e error) {
		if e = check(ctx, tx, g); e != nil {
			return
		}
		switch o.Status {
		case "done", "review", "failed", "cancelled":
		default:
			return v, t.ErrState
		}
		if !id.MatchString(o.ReportID) {
			return v, ErrInvalid
		}
		c, e := load(tx, g.ProjectID)
		if e != nil {
			return
		}
		v = c[g.TaskID]
		if v.Status != "running" || v.Generation != g.Generation || v.Revision != g.ExpectedRevision+1 {
			return v, t.ErrState
		}
		b, _ := json.Marshal(o)
		if _, e = tx.Exec("UPDATE grants SET outcome=? WHERE attempt=?", b, g.AttemptID); e != nil {
			return
		}
		v.Status = o.Status
		v.Revision++
		if e = c.persist(tx, v, false); e != nil {
			return
		}
		// Only an explicit retry can turn a failed prerequisite into done.
		if o.Status == "done" {
			for _, child := range c {
				if child.Status == "blocked" && c.ready(child) {
					child.Status = "queued"
					child.Revision++
					if e = c.persist(tx, child, false); e != nil {
						return
					}
				}
			}
		}
		return
	})
}
func (s *Store) Lookup(ctx context.Context, k t.Key, generation uint64, attempt string) (t.Resolution, error) {
	g, o, e := readGrant(ctx, s.db, attempt)
	if errors.Is(e, sql.ErrNoRows) {
		return t.Resolution{Status: "absent"}, nil
	}
	if e != nil {
		return t.Resolution{Status: "unknown"}, e
	}
	if g.Key != k || g.Generation != generation {
		return t.Resolution{Status: "absent"}, nil
	}
	if o != nil {
		return t.Resolution{Status: "finished", Outcome: o}, nil
	}
	if !time.Now().Before(g.ValidUntil) {
		return t.Resolution{Status: "unknown"}, nil
	}
	r := t.Resolution{Status: "active"}
	if s.owner == g.WorkerID {
		r.Grant = &g
	}
	return r, nil
}

// FailUnstarted is a local recovery capability for the exclusive worker.
// The caller proves no launch from its checkpoint. The store can only
// fail this exact expired claim. It cannot grant work or unblock dependants.
func (s *Store) FailUnstarted(ctx context.Context, w t.Write, c t.Claim) (t.Task, error) {
	return s.failExpired(ctx, w, c, "", "r"+c.AttemptID, []any{"fail-unstarted", c})
}

// InterruptedOutcome authenticates an expired admission without reviving it.
// Only a matching worker may distinguish expiry from an unknown lookup.
func (s *Store) InterruptedOutcome(ctx context.Context, c t.Claim, fence string) (*t.Outcome, error) {
	if s.owner == "" || s.owner != c.WorkerID || fence == "" {
		return nil, t.ErrState
	}
	g, o, err := readGrant(ctx, s.db, c.AttemptID)
	if err != nil {
		return nil, err
	}
	if g.Claim != c || g.Fence != fence || g.ValidUntil.IsZero() || time.Now().Before(g.ValidUntil) {
		return nil, t.ErrState
	}
	return o, nil
}

func (s *Store) FailInterrupted(ctx context.Context, w t.Write, c t.Claim, fence string) (t.Task, error) {
	if fence == "" || !id.MatchString(w.IdempotencyKey) {
		return t.Task{}, t.ErrState
	}
	return s.failExpired(ctx, w, c, fence, w.IdempotencyKey, []any{"fail-interrupted", c, fence})
}

func (s *Store) failExpired(ctx context.Context, w t.Write, c t.Claim, fence, report string, request []any) (t.Task, error) {
	if s.owner == "" || !s.authorized(w, c) {
		return t.Task{}, t.ErrState
	}
	return write(ctx, s, w, request, func(tx *sql.Tx) (t.Task, error) {
		g, o, err := readGrant(ctx, tx, c.AttemptID)
		if err != nil {
			return t.Task{}, err
		}
		if g.Claim != c || o != nil || g.Fence == "" || fence != "" && g.Fence != fence || g.ValidUntil.IsZero() || time.Now().Before(g.ValidUntil) {
			return t.Task{}, t.ErrState
		}
		cards, err := load(tx, c.ProjectID)
		if err != nil {
			return t.Task{}, err
		}
		v := cards[c.TaskID]
		if v.Status != "running" || v.Revision != c.ExpectedRevision+1 || v.Generation != c.Generation {
			return t.Task{}, t.ErrState
		}
		raw, _ := json.Marshal(t.Outcome{Status: "failed", ReportID: report})
		if _, err = tx.Exec("UPDATE grants SET outcome=? WHERE attempt=?", raw, c.AttemptID); err != nil {
			return t.Task{}, err
		}
		v.Status = "failed"
		v.Revision++
		return v, cards.persist(tx, v, false)
	})
}
