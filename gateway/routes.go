package gateway

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
)

var (
	ErrRoute        = errors.New("invalid or incompatible route")
	ErrRouteMissing = errors.New("route not found")
	ErrChanged      = errors.New("route target changed or deleted, review connections and save route again")
)

// Route is operator-owned. The connection editor cannot grant a route access
// to a different endpoint, model or credential by editing a referenced ID.
type Route struct {
	ID              string   `json:"id"`
	Harness         string   `json:"harness"`
	Connections     []string `json:"connections"`
	FallbackOnLimit bool     `json:"fallbackOnLimit"`
	MaxCalls        int64    `json:"maxCalls"`
	TimeoutSeconds  int      `json:"timeoutSeconds"`
	Revision        int64    `json:"revision"`
}

func (r Route) valid() bool {
	if !idRE.MatchString(r.ID) || r.Revision < 0 || len(r.Connections) == 0 || len(r.Connections) > 16 || r.FallbackOnLimit && len(r.Connections) < 2 || r.MaxCalls < 1 || r.MaxCalls > 10000 || r.TimeoutSeconds < 1 || r.TimeoutSeconds > 86400 {
		return false
	}
	for i, id := range r.Connections {
		if !idRE.MatchString(id) || slices.Contains(r.Connections[:i], id) {
			return false
		}
	}
	return true
}

func (l *Library) Routes(ctx context.Context) ([]Route, error) {
	rows, e := l.db.QueryContext(ctx, "SELECT data FROM fs_routes WHERE data IS NOT NULL ORDER BY id")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []Route{}
	for rows.Next() {
		var data []byte
		if e = rows.Scan(&data); e != nil {
			return nil, e
		}
		var r Route
		if json.Unmarshal(data, &r) != nil || !r.valid() {
			return nil, ErrRoute
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (r Route) targets(ctx context.Context, tx *sql.Tx) ([]Connection, []byte, error) {
	out := make([]Connection, 0, len(r.Connections))
	h := sha256.New()
	for _, id := range r.Connections {
		var data []byte
		e := tx.QueryRowContext(ctx, "SELECT data FROM fs_connections WHERE id=? AND data IS NOT NULL", id).Scan(&data)
		if e == sql.ErrNoRows {
			return nil, nil, ErrMissing
		}
		if e != nil {
			return nil, nil, e
		}
		c, e := decode(data)
		if e != nil || c.ID != id || !slices.Contains(c.Harnesses, r.Harness) || (r.FallbackOnLimit && len(out) > 0 && out[0].Format != c.Format) {
			return nil, nil, ErrRoute
		}
		out = append(out, c)
		// Enabled and display name remain dynamic. Key rotation keeps the reference.
		_ = json.NewEncoder(h).Encode(c.target())
	}
	return out, h.Sum(nil), nil
}

func (l *Library) ChangeRoute(ctx context.Context, actor, key string, r Route, del bool) (Route, error) {
	if actor == "" || key == "" || len(key) > 160 || !idRE.MatchString(r.ID) || (!del && !r.valid()) {
		return Route{}, ErrRoute
	}
	if del {
		r = Route{ID: r.ID, Revision: r.Revision}
	}
	intent, _ := json.Marshal([]any{"route/v1", r, del})
	hash := fmt.Sprintf("%x", sha256.Sum256(intent))
	tx, e := l.db.BeginTx(ctx, nil)
	if e != nil {
		return Route{}, e
	}
	defer tx.Rollback()
	var old string
	var result []byte
	e = tx.QueryRowContext(ctx, "SELECT intent,result FROM fs_changes WHERE actor=? AND key=?", actor, key).Scan(&old, &result)
	if e == nil {
		if old != hash {
			return Route{}, ErrReuse
		}
		var out Route
		e = json.Unmarshal(result, &out)
		return out, e
	}
	if e != sql.ErrNoRows {
		return Route{}, e
	}
	var rev int64
	var exists bool
	e = tx.QueryRowContext(ctx, "SELECT revision,data IS NOT NULL FROM fs_routes WHERE id=?", r.ID).Scan(&rev, &exists)
	if e != nil && e != sql.ErrNoRows {
		return Route{}, e
	}
	if !exists && del {
		return Route{}, ErrRouteMissing
	}
	if exists && rev != r.Revision || !exists && r.Revision != 0 {
		return Route{}, ErrConflict
	}
	r.Revision = rev + 1
	result, _ = json.Marshal(r)
	var data, pins []byte
	if !del {
		_, pins, e = r.targets(ctx, tx)
		if e != nil {
			return Route{}, e
		}
		data = result
	}
	if _, e = tx.ExecContext(ctx, "INSERT OR REPLACE INTO fs_routes (id,revision,data,pins) VALUES (?,?,?,?)", r.ID, r.Revision, data, pins); e != nil {
		return Route{}, e
	}
	if _, e = tx.ExecContext(ctx, "INSERT INTO fs_changes VALUES (?,?,?,?)", actor, key, hash, result); e != nil {
		return Route{}, e
	}
	return r, tx.Commit()
}

// ResolveRoute returns a consistent snapshot for one launch. Never look up
// mutable IDs again after comparing the stored target fingerprints.
func (l *Library) ResolveRoute(ctx context.Context, id string) (Route, []Connection, error) {
	return l.resolveRoute(ctx, id, false)
}

// ListedPlan checks the catalog of each eligible target in operator order.
// No SQL transaction spans a network request. Recheck pins and availability
// before handing the harness the subset confirmed during this launch.
func (l *Library) ListedPlan(ctx context.Context, approved Route) ([]Connection, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	r, candidates, err := l.resolveRoute(ctx, approved.ID, true)
	if err != nil {
		return nil, err
	}
	if r.Revision != approved.Revision {
		return nil, ErrChanged
	}
	listed := map[string]int64{}
	// Leave time for the remaining catalogs and the final policy check.
	end, _ := ctx.Deadline()
	for i, c := range candidates {
		share := min(9*time.Second, time.Until(end)/time.Duration(len(candidates)-i+1))
		probeCtx, stop := context.WithTimeout(ctx, share)
		probe, err := l.Test(probeCtx, c.ID, c.Revision)
		timedOut := probeCtx.Err() == context.DeadlineExceeded
		stop()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if timedOut {
			continue
		}
		if err != nil {
			return nil, err
		}
		if probe.OK {
			listed[c.ID] = c.Revision
			if !r.FallbackOnLimit {
				break
			}
		}
	}
	if len(listed) == 0 {
		return nil, errors.New("no route model confirmed by catalog")
	}
	current, targets, err := l.resolveRoute(ctx, approved.ID, true)
	if err != nil {
		return nil, err
	}
	if current.Revision != r.Revision {
		return nil, ErrChanged
	}
	var plan []Connection
	for _, c := range targets {
		if rev, ok := listed[c.ID]; ok && rev == c.Revision {
			plan = append(plan, c)
		}
	}
	if len(plan) == 0 {
		return nil, ErrChanged
	}
	return plan, nil
}

func (l *Library) resolveRoute(ctx context.Context, id string, all bool) (Route, []Connection, error) {
	tx, e := l.db.BeginTx(ctx, nil)
	if e != nil {
		return Route{}, nil, e
	}
	defer tx.Rollback()
	var data, pins []byte
	e = tx.QueryRowContext(ctx, "SELECT data,pins FROM fs_routes WHERE id=? AND data IS NOT NULL", id).Scan(&data, &pins)
	if e == sql.ErrNoRows {
		return Route{}, nil, ErrRouteMissing
	}
	if e != nil {
		return Route{}, nil, e
	}
	var r Route
	if json.Unmarshal(data, &r) != nil || !r.valid() || r.ID != id {
		return Route{}, nil, ErrRoute
	}
	targets, current, e := r.targets(ctx, tx)
	if e == ErrMissing || e == ErrRoute {
		return Route{}, nil, ErrChanged
	}
	if e != nil {
		return Route{}, nil, e
	}
	if !bytes.Equal(pins, current) {
		return Route{}, nil, ErrChanged
	}
	policy, e := LoadEgress()
	if e != nil {
		return Route{}, nil, e
	}
	var plan []Connection
	for _, c := range targets {
		ok, e := eligible(ctx, tx, c, r.Harness, policy)
		if e != nil {
			return Route{}, nil, e
		}
		if ok {
			plan = append(plan, c)
			if !all && !r.FallbackOnLimit {
				break
			}
		}
	}
	if len(plan) == 0 {
		return Route{}, nil, errors.New("route has no available connection with a bound credential")
	}
	return r, plan, nil
}
