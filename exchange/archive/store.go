// Package archive projects an ordered broker feed into a private PostgreSQL
// database. The cursor and event transition commit in one transaction.
package archive

import (
	"context"
	"errors"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"forge.local/exchange"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrInvalid     = errors.New("archive: invalid configuration or event")
	ErrDenied      = errors.New("archive: reader cannot perform this operation")
	ErrUnavailable = errors.New("archive: database unavailable or unexpected role")
	ErrConflict    = errors.New("archive: route or state conflict")
	ErrNotFound    = errors.New("archive: event not found")
	token          = regexp.MustCompile("^[a-z][a-z0-9_-]{0,62}$")
	orderID        = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$")
)

const DefaultTTL = 48 * time.Hour

type Store struct {
	pool   *pgxpool.Pool
	ttl    time.Duration
	reader bool
}

func Open(ctx context.Context, dsn string, ttl time.Duration) (*Store, error) {
	if ttl == 0 {
		ttl = DefaultTTL
	}
	if ttl < 0 || ttl > 365*24*time.Hour {
		return nil, ErrInvalid
	}
	return open(ctx, dsn, ttl, false)
}

func OpenReader(ctx context.Context, dsn string) (*Store, error) { return open(ctx, dsn, 0, true) }

func open(ctx context.Context, dsn string, ttl time.Duration, reader bool) (*Store, error) {
	if strings.TrimSpace(dsn) == "" {
		return nil, ErrInvalid
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, ErrInvalid
	}
	c := cfg.ConnConfig
	if len(c.Fallbacks) != 0 || (!filepath.IsAbs(c.Host) && (c.Host == "" || c.TLSConfig == nil || c.TLSConfig.InsecureSkipVerify || c.TLSConfig.ServerName != c.Host)) {
		return nil, ErrInvalid
	}
	cfg.MaxConns = 8
	cfg.MinConns = 0
	cfg.MinIdleConns = 0
	c.ConnectTimeout = 5 * time.Second
	c.RuntimeParams = map[string]string{"search_path": "pg_catalog", "application_name": "forge_archive", "statement_timeout": "15000", "lock_timeout": "5000", "synchronous_commit": "on"}
	if reader {
		c.RuntimeParams["default_transaction_read_only"] = "on"
	}
	cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
		var ok bool
		err := conn.QueryRow(ctx, `select current_user=session_user
    and not (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication)
    and pg_has_role(session_user,'forge_archive_reader','usage')=$1
    and pg_has_role(session_user,'forge_archive_runtime','usage')<>$1
    and not has_schema_privilege(session_user,'forge_archive','create')
    and has_table_privilege(session_user,'forge_archive.states','select')<>$1
    and has_table_privilege(session_user,'forge_archive.cursors','select')<>$1
    and has_table_privilege(session_user,'forge_archive.recent','select')
    and has_table_privilege(session_user,'forge_archive.summary','select')
    from pg_roles where rolname=session_user`, reader).Scan(&ok)
		if err != nil || !ok {
			return ErrUnavailable
		}
		return nil
	}
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, ErrUnavailable
	}
	if err = db.Ping(ctx); err != nil {
		db.Close()
		return nil, safe(ctx, err)
	}
	return &Store{pool: db, reader: reader, ttl: ttl}, nil
}

func (s *Store) Close() { s.pool.Close() }

// Database diagnostics and DSN parsing errors may contain secrets.
func safe(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if errors.Is(err, ErrConflict) {
		return ErrConflict
	}
	return ErrUnavailable
}

func valid(e exchange.Event) bool {
	switch e.State {
	case "pending", "unknown", "done", "expired":
	default:
		return false
	}
	return token.MatchString(e.Project) && orderID.MatchString(e.ID) && token.MatchString(e.To) && token.MatchString(e.Kind) &&
		e.Revision > 0 && !e.At.IsZero() && e.At.Year() > 0 && e.At.Year() <= 9999
}

// Apply requires sequential delivery in increasing revision order per project.
// A redelivery, including one after Prune, cannot advance the project cursor.
func (s *Store) Apply(ctx context.Context, e exchange.Event) error {
	if s.reader {
		return ErrDenied
	}
	if !valid(e) {
		return ErrInvalid
	}
	rev := strconv.FormatUint(e.Revision, 10)
	at := e.At.UTC()
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `insert into forge_archive.cursors as c(project,revision)
   values ($1,$2::text::numeric) on conflict (project) do update
   set revision=excluded.revision where c.revision<excluded.revision`, e.Project, rev)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		tag, err = tx.Exec(ctx, `insert into forge_archive.states as s(project,id,kind,department,state,revision,at,submicro)
   values ($1,$2,$3,$4,$5,$6::text::numeric,$7,$8)
   on conflict(project,id) do update set
    revision=excluded.revision, state=excluded.state,
    at=case when s.state=excluded.state then s.at else excluded.at end,
    submicro=case when s.state=excluded.state then s.submicro else excluded.submicro end
   where s.kind=excluded.kind and s.department=excluded.department and
    (s.state=excluded.state or s.state='pending' or (s.state='unknown' and excluded.state in ('done','expired')))`,
			e.Project, e.ID, e.Kind, e.To, e.State, rev, at.Truncate(time.Microsecond), at.Nanosecond()%1000)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrConflict
		}
		return nil
	})
	return safe(ctx, err)
}

// PruneProject uses the database clock and never deletes the per-project cursor.
func (s *Store) PruneProject(ctx context.Context, project string) (int64, error) {
	if s.reader {
		return 0, ErrDenied
	}
	if !token.MatchString(project) {
		return 0, ErrInvalid
	}
	// Strict comparison keeps any sub-microsecond remainder through its deadline.
	us := (s.ttl + time.Microsecond - 1) / time.Microsecond
	tag, err := s.pool.Exec(ctx, `delete from forge_archive.states
   where project=$1 and state in ('done','expired') and at < statement_timestamp()-$2::bigint*interval '1 microsecond'`, project, int64(us))
	return tag.RowsAffected(), safe(ctx, err)
}
