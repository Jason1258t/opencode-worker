package analytics

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var (
	ErrDestination = errors.New("use a dedicated PostgreSQL DSN with sslmode=verify-full or a local Unix socket")
	ErrDelivery    = errors.New("analytics delivery unconfirmed; records retained")
)

type message struct{ id, payload string }

func destination(dsn string) (*pgx.ConnConfig, error) {
	if dsn == "" {
		return nil, ErrDestination
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || len(cfg.Fallbacks) != 0 ||
		(!filepath.IsAbs(cfg.Host) && (cfg.TLSConfig == nil || cfg.TLSConfig.InsecureSkipVerify || cfg.TLSConfig.ServerName == "")) {
		return nil, ErrDestination
	}
	return cfg, nil
}

// PostgresSummary aggregates rows visible to the reader under its database policies.
func PostgresSummary(ctx context.Context, dsn string) (Summary, error) {
	cfg, err := destination(dsn)
	if err != nil {
		return Summary{}, err
	}
	var sum Summary
	err = retry(ctx, func(ctx context.Context) error {
		conn, err := pgx.ConnectConfig(ctx, cfg)
		if err != nil {
			return err
		}
		defer conn.Close(ctx)
		rows, err := conn.Query(ctx, summaryQuery("forge_analytics.events"))
		if err != nil {
			return err
		}
		defer rows.Close()
		sum, err = readSummary(rows)
		return err
	})
	if err == ErrDelivery {
		return Summary{}, errors.New("analytics summary unavailable")
	}
	if err != nil {
		return Summary{}, err
	}
	return sum, nil
}

// Flush forwards up to limit observations. An acknowledged event remains available
// locally for summaries. A store is bound operationally to one destination.
func (s *Store) Flush(ctx context.Context, dsn string, limit int) (int, error) {
	cfg, err := destination(dsn)
	if err != nil {
		return 0, err
	}
	// Do not forward a previously bound outbox to a different project or writer.
	// Pin the first verified connection. Password and CA rotation do not change the pin.
	target := fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%s\x00%d\x00%s\x00%s", cfg.Host, cfg.Port, cfg.Database, cfg.User))))
	var pinned string
	if err = s.db.QueryRowContext(ctx, "SELECT coalesce((SELECT target FROM sink WHERE singleton=1),'')").Scan(&pinned); err != nil {
		return 0, err
	}
	if pinned != "" && pinned != target {
		return 0, ErrDestination
	}
	return s.flush(ctx, limit, func(ctx context.Context, batch []message) error {
		conn, err := pgx.ConnectConfig(ctx, cfg)
		if err != nil {
			return err
		}
		defer conn.Close(ctx)
		if pinned == "" {
			if _, err = s.db.ExecContext(ctx, "INSERT INTO sink VALUES(1,?) ON CONFLICT DO NOTHING", target); err != nil {
				return err
			}
			var actual string
			if err = s.db.QueryRowContext(ctx, "SELECT target FROM sink WHERE singleton=1").Scan(&actual); err != nil {
				return err
			}
			if actual != target {
				return ErrDestination
			}
			pinned = actual
		}
		return deliver(ctx, conn, batch)
	})
}

func (s *Store) flush(ctx context.Context, limit int, send func(context.Context, []message) error) (int, error) {
	if limit < 1 || limit > 1000 {
		return 0, ErrInvalid
	}
	rows, err := s.db.QueryContext(ctx, "SELECT id,payload FROM events WHERE sent=0 ORDER BY rowid LIMIT ?", limit)
	if err != nil {
		return 0, err
	}
	var batch []message
	for rows.Next() {
		var m message
		if err = rows.Scan(&m.id, &m.payload); err != nil {
			rows.Close()
			return 0, err
		}
		batch = append(batch, m)
	}
	rows.Close()
	if err = rows.Err(); err != nil || len(batch) == 0 {
		return 0, err
	}
	// A reconnect starts with readback, including after a lost COMMIT response.
	if err = retry(ctx, func(ctx context.Context) error { return send(ctx, batch) }); err != nil {
		return 0, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	for _, m := range batch {
		if _, err = tx.ExecContext(ctx, "UPDATE events SET sent=1 WHERE id=? AND payload=?", m.id, m.payload); err != nil {
			return 0, err
		}
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return len(batch), nil
}

func deliver(ctx context.Context, c *pgx.Conn, batch []message) error {
	ids := make([]string, len(batch))
	payloads := make([]string, len(batch))
	for i, m := range batch {
		ids[i] = m.id
		payloads[i] = m.payload
	}
	tx, err := c.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	const input = `unnest($1::text[], $2::text[]) as incoming(id,body)`
	const check = `SELECT count(*), count(*) FILTER(WHERE e.payload <> incoming.body::jsonb)
   FROM ` + input + ` JOIN forge_analytics.events e ON e.producer=current_user AND e.event_id=incoming.id`
	var seen, mismatch int
	verify := func() error {
		if err := tx.QueryRow(ctx, check, ids, payloads).Scan(&seen, &mismatch); err != nil {
			return err
		}
		if mismatch > 0 {
			return ErrConflict
		}
		return nil
	}
	if err = verify(); err != nil {
		return err
	}
	if seen < len(batch) {
		_, err = tx.Exec(ctx, `INSERT INTO forge_analytics.events(event_id,payload)
    SELECT id,body::jsonb FROM `+input+` ON CONFLICT DO NOTHING`, ids, payloads)
		if err != nil {
			return err
		}
		if err = verify(); err != nil {
			return err
		}
		if seen != len(batch) {
			return ErrConflict
		}
	}
	return tx.Commit(ctx)
}

func retry(ctx context.Context, work func(context.Context) error) error {
	var err error
	for i := 0; i < 3; i++ {
		if i != 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(i) * 200 * time.Millisecond):
			}
		}
		attempt, cancel := context.WithTimeout(ctx, 10*time.Second)
		err = work(attempt)
		cancel()
		if err == nil {
			break
		}
		if errors.Is(err, ErrDestination) {
			return ErrDestination
		}
		if errors.Is(err, ErrConflict) {
			return ErrConflict
		}
		var pg *pgconn.PgError
		if errors.As(err, &pg) && !pgconn.SafeToRetry(err) && pg.Code != "40001" && pg.Code != "40P01" {
			return ErrDelivery
		}
	}
	if err != nil {
		return ErrDelivery
	}
	return nil
}
