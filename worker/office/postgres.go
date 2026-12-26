package office

import (
	"context"
	"crypto/tls"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

// OpenPostgres keeps files and agent desks private to the operator. Only the
// database owns order state. Never initialize a local ledger on network failure.
func OpenPostgres(ctx context.Context, dir string, cfg Config, dsn string) (*Store, error) {
	if dir == "" {
		return nil, ErrInvalid
	}
	return openPG(ctx, dir, cfg, dsn, false)
}

func OpenPostgresReader(ctx context.Context, cfg Config, dsn string) (*Store, error) {
	return openPG(ctx, "", cfg, dsn, true)
}

var ErrUnavailable = errors.New("office: PostgreSQL unavailable or incorrect service role")

func trustedEndpoint(host string, c *tls.Config) bool {
	return filepath.IsAbs(host) || host != "" && c != nil && !c.InsecureSkipVerify && c.ServerName == host
}

func openPG(ctx context.Context, dir string, cfg Config, dsn string, reader bool) (*Store, error) {
	cfg, err := validatedConfig(cfg)
	if err != nil || strings.TrimSpace(dsn) == "" {
		return nil, ErrInvalid
	}
	c, err := pgx.ParseConfig(dsn)
	if err != nil || !trustedEndpoint(c.Host, c.TLSConfig) {
		return nil, ErrInvalid
	}
	for _, f := range c.Fallbacks {
		if !trustedEndpoint(f.Host, f.TLSConfig) {
			return nil, ErrInvalid
		}
	}
	c.ConnectTimeout = 5 * time.Second
	// Only fixed session settings. All SQL identifiers are static.
	c.RuntimeParams = map[string]string{"search_path": "pg_catalog,forge_office,pg_temp", "application_name": "forge_office", "statement_timeout": "15000", "lock_timeout": "5000", "default_transaction_isolation": "read committed", "synchronous_commit": "on"}
	if reader {
		c.RuntimeParams["default_transaction_read_only"] = "on"
	}
	var authority string
	attest := func(ctx context.Context, conn *pgx.Conn) error {
		var id string
		err := conn.QueryRow(ctx, `select authority::text from forge_office.metadata,pg_catalog.pg_roles
     where version=1 and rolname=session_user and current_user=session_user
     and not (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication)
     and pg_has_role(session_user,'forge_office_reader','usage')=$1
     and pg_has_role(session_user,'forge_office_runtime','usage')<>$1
     and has_table_privilege(session_user,'forge_office.orders','select')<>$1
     and has_table_privilege(session_user,'forge_office.notes','select')<>$1
     and not has_schema_privilege(session_user,'forge_office','create')`, reader).Scan(&id)
		if err != nil || id == "" || (authority != "" && authority != id) {
			return ErrUnavailable
		}
		// The initial Ping below completes before this pool is shared.
		if authority == "" {
			authority = id
		}
		return nil
	}
	db := stdlib.OpenDB(*c, stdlib.OptionAfterConnect(attest))
	db.SetMaxOpenConns(12)
	db.SetMaxIdleConns(3)
	if err = db.PingContext(ctx); err != nil {
		db.Close()
		return nil, ErrUnavailable
	}
	if !reader {
		dir, err = pinDirectory(ctx, dir, authority)
		if err != nil {
			db.Close()
			return nil, err
		}
	}
	return &Store{dir: dir, cfg: cfg, db: db, pg: true, reader: reader, now: func() time.Time { return time.Now().UTC() }}, nil
}

// Refuse to rebind an existing workspace to a different authority. Never put
// connection strings, user names or passwords in the marker.
func pinDirectory(ctx context.Context, dir, id string) (string, error) {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if err = privateDir(dir); err != nil {
		return "", err
	}
	dir, err = filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	unlock, err := writer(ctx, dir)
	if err != nil {
		return "", err
	}
	defer unlock()
	if _, err = os.Lstat(filepath.Join(dir, "office.db")); !os.IsNotExist(err) {
		return "", ErrDenied
	}
	path := filepath.Join(dir, "office.authority")
	if info, e := os.Lstat(path); e == nil {
		if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() != int64(len(id)) {
			return "", ErrDenied
		}
		data, e := os.ReadFile(path)
		if e != nil || string(data) != id {
			return "", ErrDenied
		}
	} else if os.IsNotExist(e) {
		f, e := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
		if e != nil {
			return "", e
		}
		_, e = f.WriteString(id)
		if e = errors.Join(e, f.Sync(), f.Close()); e != nil {
			return "", e
		}
	} else {
		return "", e
	}
	return dir, nil
}

func (s *Store) writeTurn(ctx context.Context) (func(), error) {
	if s.reader {
		return nil, ErrDenied
	}
	if s.pg {
		return func() {}, nil
	}
	return writer(ctx, s.dir)
}

// Serialize only contenders for the same resource. All predicates are
// rechecked in subsequent READ COMMITTED statements after acquiring the lock.
func (x *session) resource(key string) error {
	if !x.pg {
		return nil
	}
	_, err := x.Exec("select pg_advisory_xact_lock(hashtextextended($1, 0))", x.project+"/"+key)
	return err
}

func (s *Store) lockOrder(ctx context.Context, tx *sql.Tx, project, id string) error {
	if !s.pg {
		return nil
	}
	var one int
	err := tx.QueryRowContext(ctx, "select 1 from orders where project=$1 and id=$2 for update", project, id).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrDenied
	}
	return err
}
