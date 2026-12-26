package gateway

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// An older probe must never evict the health of a newer connection revision.
const saveHealth = `INSERT OR REPLACE INTO fs_health (id,revision,observed,result)
	SELECT id,revision,?,? FROM fs_connections WHERE id=? AND revision=? AND data IS NOT NULL`

// Test makes a fresh observation for CLI and route selection.
func (l *Library) Test(ctx context.Context, id string, revision int64) (Probe, error) {
	c, err := l.Get(ctx, id)
	if err != nil {
		return Probe{}, err
	}
	if revision != c.Revision {
		return Probe{}, ErrConflict
	}
	p := c.checkCatalog(ctx)
	b, _ := json.Marshal(p)
	_, err = l.db.ExecContext(ctx, saveHealth, time.Now().Unix(), b, id, revision)
	return p, err
}

var ErrProbeUnknown = errors.New("catalog probe outcome unknown")

// TestOnce is for authenticated panel mutations. Reserve the shared operation
// key before leaving SQLite, without holding the library lock across HTTP.
// An empty blob means the attempt is in flight or its process died. Only the
// caller that committed the reservation can publish the observation.
func (l *Library) TestOnce(ctx context.Context, actor, key, id string, revision int64) (Probe, error) {
	if actor == "" || key == "" || len(key) > 160 || !idRE.MatchString(id) || revision < 0 {
		return Probe{}, ErrInvalid
	}
	intent, _ := json.Marshal([]any{"probe/v1", id, revision})
	hash := fmt.Sprintf("%x", sha256.Sum256(intent))
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return Probe{}, err
	}
	defer tx.Rollback()
	var old string
	var result []byte
	err = tx.QueryRowContext(ctx, "SELECT intent,result FROM fs_changes WHERE actor=? AND key=?", actor, key).Scan(&old, &result)
	if err == nil {
		if old != hash {
			return Probe{}, ErrReuse
		}
		p, _, ok := decodeCatalog(result)
		if !ok {
			return Probe{}, ErrProbeUnknown
		}
		return p, nil
	}
	if err != sql.ErrNoRows {
		return Probe{}, err
	}
	c, err := getConnection(ctx, tx, id)
	if err != nil {
		return Probe{}, err
	}
	if c.Revision != revision {
		return Probe{}, ErrConflict
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO fs_changes(actor,key,intent,result) VALUES(?,?,?,x'')", actor, key, hash); err != nil {
		return Probe{}, err
	}
	if tx.Commit() != nil {
		return Probe{}, ErrProbeUnknown
	}
	p := c.checkCatalog(ctx)
	if ctx.Err() != nil {
		// Cancelling the caller is not evidence that the endpoint is down.
		return Probe{}, ErrProbeUnknown
	}
	return l.finishProbe(ctx, actor, key, hash, c, p)
}

func (l *Library) finishProbe(ctx context.Context, actor, key, hash string, c Connection, p Probe) (Probe, error) {
	b, _ := json.Marshal(p)
	observed := time.Now().Unix()
	save, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	write, err := l.db.BeginTx(save, nil)
	if err != nil {
		return Probe{}, ErrProbeUnknown
	}
	defer write.Rollback()
	r, err := write.ExecContext(save, "UPDATE fs_changes SET result=? WHERE actor=? AND key=? AND intent=? AND result=x''", b, actor, key, hash)
	if err != nil {
		return Probe{}, ErrProbeUnknown
	}
	if n, err := r.RowsAffected(); err != nil || n != 1 {
		return Probe{}, ErrProbeUnknown
	}
	if _, err = write.ExecContext(save, saveHealth, observed, b, c.ID, c.Revision); err != nil || write.Commit() != nil {
		return Probe{}, ErrProbeUnknown
	}
	return p, nil
}
