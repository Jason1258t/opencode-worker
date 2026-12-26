// Package analytics records bounded metadata. It never needs a prompt or response.
package analytics

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"time"

	_ "modernc.org/sqlite"
)

type Event struct {
	ID           string    `json:"id"`
	Model        string    `json:"model"`
	Harness      string    `json:"harness"`
	Origin       string    `json:"origin"`
	Kind         string    `json:"kind"`
	RequestID    string    `json:"requestId,omitempty"`
	CallID       string    `json:"callId,omitempty"`
	Outcome      string    `json:"outcome,omitempty"`
	TTFTMs       *int64    `json:"ttftMs,omitempty"`
	OutputTokens *int64    `json:"outputTokens,omitempty"`
	At           time.Time `json:"at"`
}

var (
	ErrInvalid  = errors.New("invalid analytics metadata")
	ErrConflict = errors.New("analytics identity reused with different metadata")
	token       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	model       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_./:+@~-]{0,199}$`)
	secret      = regexp.MustCompile(`(?i)^(sk-|sb_secret_|gh[pousr]_|github_pat_|AKIA|eyJ[A-Za-z0-9_-]+\.)`)
)

func validID(s string) bool     { return token.MatchString(s) && !secret.MatchString(s) }
func validMetric(n *int64) bool { return n == nil || *n >= 0 && *n <= 2147483647 }
func (e Event) valid() bool {
	if !validID(e.ID) || !validID(e.Harness) || !model.MatchString(e.Model) || secret.MatchString(e.Model) ||
		e.At.Year() < 1 || e.At.Year() > 9999 || (e.RequestID != "" && !validID(e.RequestID)) {
		return false
	}
	switch e.Origin {
	case "live", "benchmark", "probe", "demo":
	default:
		return false
	}
	if e.Kind == "call" {
		return e.RequestID != "" && validID(e.CallID) && (e.Outcome == "success" || e.Outcome == "error" || e.Outcome == "unknown") && validMetric(e.TTFTMs) && validMetric(e.OutputTokens)
	}
	if e.CallID != "" || e.TTFTMs != nil || e.OutputTokens != nil {
		return false
	}
	switch e.Kind {
	case "request":
		return e.RequestID != "" && e.Outcome == ""
	case "quality":
		return e.Outcome == "passed" || e.Outcome == "failed" || e.Outcome == "unknown"
	}
	return false
}

type Store struct {
	db   *sql.DB
	path string
}

func Open(path string) (*Store, error) {
	if path == "" {
		return nil, ErrInvalid
	}
	p, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = f.Close(); err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: p}
	db, err := sql.Open("sqlite", u.String()+"?_pragma=busy_timeout(3000)&_pragma=synchronous(FULL)&_txlock=immediate")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS queue_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  max_pending INTEGER NOT NULL DEFAULT 10000 CHECK(max_pending BETWEEN 1 AND 1000000),
  rejected INTEGER NOT NULL DEFAULT 0,
  first_rejected TEXT, last_rejected TEXT
 );
 INSERT OR IGNORE INTO queue_state(singleton) VALUES(1);
 CREATE TABLE IF NOT EXISTS sink (singleton INTEGER PRIMARY KEY CHECK(singleton=1), target TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload)),
  sent INTEGER NOT NULL DEFAULT 0 CHECK(sent in (0,1))
 );
 CREATE INDEX IF NOT EXISTS pending ON events(sent);
 CREATE UNIQUE INDEX IF NOT EXISTS request_once ON events(json_extract(payload,'$.requestId')) WHERE json_extract(payload,'$.kind')='request';
 CREATE UNIQUE INDEX IF NOT EXISTS call_once ON events(json_extract(payload,'$.callId')) WHERE json_extract(payload,'$.kind')='call';` + taskSchema)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db, p}, nil
}

func (s *Store) Close() error                              { return s.db.Close() }
func (s *Store) Record(ctx context.Context, e Event) error { return s.record(ctx, []Event{e}) }

// RecordBatch admits related measurements atomically, including a request
// and its first observed call. Replayed request IDs retain their original time.
func (s *Store) RecordBatch(ctx context.Context, events ...Event) error { return s.record(ctx, events) }

func (s *Store) record(ctx context.Context, events []Event) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Event writes and entire replay records share one admission decision.
	if _, err = tx.ExecContext(ctx, "SAVEPOINT intake"); err != nil {
		return err
	}
	inserted := 0
	for _, e := range events {
		if !e.valid() {
			return ErrInvalid
		}
		var old string
		err = tx.QueryRowContext(ctx, "SELECT payload FROM events WHERE id=?", e.ID).Scan(&old)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if e.At.IsZero() {
			if old == "" {
				e.At = time.Now()
			} else {
				var prior Event
				if err = json.Unmarshal([]byte(old), &prior); err != nil {
					return err
				}
				e.At = prior.At
			}
		}
		e.At = e.At.UTC()
		payload, err := json.Marshal(e)
		if err != nil {
			return ErrInvalid
		}
		if old != "" {
			if old != string(payload) {
				return ErrConflict
			}
			continue
		}
		result, err := tx.ExecContext(ctx, "INSERT INTO events(id,payload) VALUES(?,?) ON CONFLICT DO NOTHING", e.ID, string(payload))
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n != 1 {
			return ErrConflict
		}
		inserted++
	}
	if inserted > 0 {
		var overflow bool
		err = tx.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM events WHERE sent=0)>max_pending FROM queue_state WHERE singleton=1").Scan(&overflow)
		if err != nil {
			return err
		}
		if overflow {
			if _, err = tx.ExecContext(ctx, "ROLLBACK TO intake"); err != nil {
				return err
			}
			now := time.Now().UTC().Format(time.RFC3339Nano)
			_, err = tx.ExecContext(ctx, `UPDATE queue_state SET rejected=rejected+?,first_rejected=coalesce(first_rejected,?),last_rejected=? WHERE singleton=1`, inserted, now, now)
			if err != nil {
				return err
			}
			if err = tx.Commit(); err != nil {
				return err
			}
			return ErrFull
		}
	}
	return tx.Commit()
}

func (s *Store) Pending(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM events WHERE sent=0").Scan(&n)
	return n, err
}
