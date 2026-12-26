// Package taskpg implements the Forge TaskService over a private PostgreSQL API.
package taskpg

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	t "forge.local/contracts/taskservice/v1"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

type Store struct {
	pool             *pgxpool.Pool
	authority, owner string
}

var _ t.TaskService = (*Store)(nil)

type args = map[string]any

// Check effective pgx settings, including implicit plaintext fallbacks
// from sslmode=prefer. Only numeric loopback and Unix sockets may omit TLS.
func safeEndpoint(host string, cfg *tls.Config) bool {
	if filepath.IsAbs(host) || net.ParseIP(host).IsLoopback() {
		return true
	}
	return host != "" && cfg != nil && !cfg.InsecureSkipVerify && cfg.ServerName == host
}

func connect(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	if strings.TrimSpace(dsn) == "" {
		return nil, t.ErrInvalidRequest
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, t.ErrInvalidRequest
	}
	c := cfg.ConnConfig
	if !safeEndpoint(c.Host, c.TLSConfig) {
		return nil, t.ErrInvalidRequest
	}
	for _, f := range c.Fallbacks {
		if !safeEndpoint(f.Host, f.TLSConfig) {
			return nil, t.ErrInvalidRequest
		}
	}
	cfg.MaxConns = 6
	cfg.ConnConfig.ConnectTimeout = 5 * time.Second
	// Distinguish application sessions from migration and administration tools.
	cfg.ConnConfig.RuntimeParams["application_name"] = "forge_tasks"
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, t.ErrUnavailable
	}
	return pool, nil
}

// Migrate is an explicit owner operation. Open never installs or upgrades a schema.
func Migrate(ctx context.Context, dsn string) error {
	pool, err := connect(ctx, dsn)
	if err != nil {
		return err
	}
	defer pool.Close()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	_, err = pool.Exec(ctx, schema)
	if err != nil {
		return translate(err, true)
	}
	return nil
}
func Open(ctx context.Context, dsn string) (*Store, error) {
	p, err := connect(ctx, dsn)
	if err != nil {
		return nil, err
	}
	s := &Store{pool: p}
	s.authority, err = s.AuthorityID(ctx)
	if err != nil || s.authority == "" {
		p.Close()
		return nil, t.ErrUnavailable
	}
	return s, nil
}
func (s *Store) Close() error { s.pool.Close(); return nil }

// ForWorker shares the pool. Only close the original Store. The database
// independently checks the authenticated login against the project binding.
func (s *Store) ForWorker(id string) *Store { copy := *s; copy.owner = id; return &copy }

func translate(err error, mutation bool) error {
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "P1001":
			return t.ErrNotFound
		case "P1002":
			return t.ErrExpired
		case "P1003", "22003", "22P02", "22021", "22P05":
			return t.ErrInvalidRequest
		case "P1004":
			return t.ErrState
		case "P1005":
			return t.ErrKeyReuse
		case "P1006":
			return t.ErrConflict
		case "P1007":
			return t.ErrInvalidDependency
		}
		return t.ErrUnavailable
	}
	if mutation {
		return t.ErrUnknown
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return t.ErrUnavailable
}

func call[T any](ctx context.Context, s *Store, op string, w *t.Write, arg args) (out T, err error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	// Pin every operation to the dataset selected by Open, including when
	// the pool replaces a connection. Initial discovery has no prior ID.
	if s.authority != "" {
		arg["authority"] = s.authority
	}
	var data []byte
	if w == nil {
		err = s.pool.QueryRow(ctx, "SELECT forge_tasks.read($1,$2)", op, arg).Scan(&data)
	} else {
		err = s.pool.QueryRow(ctx, "SELECT forge_tasks.write($1,$2,$3,$4)", op, w.ActorID, w.IdempotencyKey, arg).Scan(&data)
	}
	if err != nil {
		return out, translate(err, w != nil)
	}
	if data == nil && op == "watch" {
		return out, nil
	}
	if err = json.Unmarshal(data, &out); err != nil {
		return out, translate(err, w != nil)
	}
	return out, nil
}
func (s *Store) AuthorityID(ctx context.Context) (string, error) {
	id, err := call[string](ctx, s, "authority", nil, args{})
	if err == nil && s.authority != "" && s.authority != id {
		return "", t.ErrUnavailable
	}
	return id, err
}
func (s *Store) RegisterProject(ctx context.Context, w t.Write, p, root string) (t.Project, error) {
	return call[t.Project](ctx, s, "register", &w, args{"project": p, "root": root})
}
func (s *Store) Get(ctx context.Context, k t.Key) (t.Task, error) {
	return call[t.Task](ctx, s, "get", nil, args{"project": k.ProjectID, "task": k.TaskID})
}

func page[T any](p t.Page, items []T, snap string) ([]T, string, error) {
	start := 0
	if p.PageToken != "" {
		prefix, offset, ok := strings.Cut(p.PageToken, ".")
		n, err := strconv.Atoi(offset)
		if !ok || prefix != snap || err != nil || n < 1 || n >= len(items) {
			return nil, "", t.ErrExpired
		}
		start = n
	}
	if p.Limit <= 0 {
		p.Limit = 100
	}
	if p.Limit < len(items)-start {
		return items[start : start+p.Limit], snap + "." + strconv.Itoa(start+p.Limit), nil
	}
	return items[start:], "", nil
}
func (s *Store) Projects(ctx context.Context, p t.Page) (out t.Projects, err error) {
	items, err := call[[]t.Project](ctx, s, "projects", nil, args{})
	if err != nil {
		return out, err
	}
	data, _ := json.Marshal(items)
	prefix := fmt.Sprintf("%x", sha256.Sum256(append([]byte(s.authority), data...)))
	out.Items, out.NextPageToken, err = page(p, items, prefix)
	return
}
func (s *Store) prefix(project string) string {
	return fmt.Sprintf("%x-", sha256.Sum256([]byte(s.authority+"/"+project)))
}
func (s *Store) List(ctx context.Context, project string, p t.Page) (out t.Tasks, err error) {
	snapshot, err := call[struct {
		Seq   int64
		Cards map[string]t.Task
	}](ctx, s, "list", nil, args{"project": project})
	if err != nil {
		return out, err
	}
	out.Cursor = s.prefix(project) + strconv.FormatInt(snapshot.Seq, 10)
	items := make([]t.Task, 0, len(snapshot.Cards))
	for _, v := range snapshot.Cards {
		items = append(items, v)
	}
	slices.SortFunc(items, func(a, b t.Task) int { return strings.Compare(a.TaskID, b.TaskID) })
	out.Items, out.NextPageToken, err = page(p, items, out.Cursor)
	return
}

func (s *Store) edit(ctx context.Context, w t.Write, op string, k t.Key, rev uint64, f t.Fields) (t.Task, error) {
	if op == "create" || op == "replace" {
		if strings.TrimSpace(f.Title) == "" {
			return t.Task{}, t.ErrInvalidRequest
		}
		for _, c := range f.Criteria {
			if strings.TrimSpace(c) == "" {
				return t.Task{}, t.ErrInvalidRequest
			}
		}
	}
	if f.Criteria == nil {
		f.Criteria = []string{}
	}
	if f.DependsOn == nil {
		f.DependsOn = []string{}
	}
	return call[t.Task](ctx, s, op, &w, args{"project": k.ProjectID, "task": k.TaskID, "rev": rev, "fields": f})
}
func (s *Store) Create(ctx context.Context, w t.Write, p string, f t.Fields) (t.Task, error) {
	return s.edit(ctx, w, "create", t.Key{ProjectID: p}, 0, f)
}
func (s *Store) Replace(ctx context.Context, w t.Write, k t.Key, r uint64, f t.Fields) (t.Task, error) {
	return s.edit(ctx, w, "replace", k, r, f)
}
func (s *Store) Delete(ctx context.Context, w t.Write, k t.Key, r uint64) error {
	_, err := s.edit(ctx, w, "delete", k, r, t.Fields{})
	return err
}
func (s *Store) Enqueue(ctx context.Context, w t.Write, k t.Key, r uint64) (t.Task, error) {
	return s.edit(ctx, w, "queue", k, r, t.Fields{})
}
func (s *Store) Acquire(ctx context.Context, w t.Write, c t.Claim) (t.Grant, error) {
	if s.owner != "" && s.owner != c.WorkerID {
		return t.Grant{}, t.ErrState
	}
	return call[t.Grant](ctx, s, "acquire", &w, args{"project": c.ProjectID, "task": c.TaskID, "rev": c.ExpectedRevision, "claim": c})
}
func (s *Store) Renew(ctx context.Context, w t.Write, g t.Grant) (t.Grant, error) {
	if s.owner != "" && s.owner != g.WorkerID {
		return t.Grant{}, t.ErrState
	}
	return call[t.Grant](ctx, s, "renew", &w, args{"project": g.ProjectID, "task": g.TaskID, "claim": g})
}
func (s *Store) Finish(ctx context.Context, w t.Write, g t.Grant, o t.Outcome) (t.Task, error) {
	if s.owner != "" && s.owner != g.WorkerID {
		return t.Task{}, t.ErrState
	}
	return call[t.Task](ctx, s, "finish", &w, args{"project": g.ProjectID, "task": g.TaskID, "claim": g, "outcome": o})
}

// FailUnstarted is an optional recovery capability for the exclusive Worker.
// Only that Worker can establish from its checkpoint that no process started.
// PostgreSQL verifies the expired admission and can only record failure.
func (s *Store) FailUnstarted(ctx context.Context, w t.Write, c t.Claim) (t.Task, error) {
	if s.owner == "" || s.owner != c.WorkerID || w.ActorID != c.WorkerID {
		return t.Task{}, t.ErrState
	}
	return call[t.Task](ctx, s, "fail-unstarted", &w, args{"project": c.ProjectID, "task": c.TaskID, "claim": c})
}

// InterruptedOutcome checks the original acquisition and expired fence.
// nil, nil means that admission is expired with no outcome yet.
func (s *Store) InterruptedOutcome(ctx context.Context, c t.Claim, fence string) (*t.Outcome, error) {
	if s.owner == "" || s.owner != c.WorkerID || fence == "" {
		return nil, t.ErrState
	}
	return call[*t.Outcome](ctx, s, "interrupted-outcome", nil, args{"project": c.ProjectID, "task": c.TaskID, "claim": c, "fence": fence})
}

func (s *Store) FailInterrupted(ctx context.Context, w t.Write, c t.Claim, fence string) (t.Task, error) {
	if s.owner == "" || s.owner != c.WorkerID || w.ActorID != c.WorkerID || fence == "" {
		return t.Task{}, t.ErrState
	}
	return call[t.Task](ctx, s, "fail-interrupted", &w, args{"project": c.ProjectID, "task": c.TaskID, "claim": c, "fence": fence})
}

func (s *Store) Lookup(ctx context.Context, k t.Key, generation uint64, attempt string) (t.Resolution, error) {
	v, err := call[t.Resolution](ctx, s, "lookup", nil, args{"project": k.ProjectID, "task": k.TaskID, "generation": generation, "attempt": attempt, "owner": s.owner})
	if err != nil {
		return t.Resolution{Status: "unknown"}, err
	}
	return v, nil
}

type subscription struct {
	store   *Store
	project string
	pos     int64
	ctx     context.Context
	cancel  context.CancelFunc
}

func (s *Store) Watch(ctx context.Context, project, after string) (t.Subscription, error) {
	var pos int64
	if after != "" {
		offset, ok := strings.CutPrefix(after, s.prefix(project))
		n, err := strconv.ParseInt(offset, 10, 64)
		if !ok || err != nil || n < 0 {
			return nil, t.ErrExpired
		}
		pos = n
	}
	sub := &subscription{store: s, project: project, pos: pos}
	if _, err := sub.poll(ctx); err != nil {
		return nil, err
	}
	sub.ctx, sub.cancel = context.WithCancel(ctx)
	return sub, nil
}
func (s *subscription) poll(ctx context.Context) (*t.Change, error) {
	return call[*t.Change](ctx, s.store, "watch", nil, args{"project": s.project, "after": s.pos})
}
func (s *subscription) Close() error { s.cancel(); return nil }
func (s *subscription) Next(ctx context.Context) (t.Change, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(s.ctx, cancel)
	defer stop()
	for {
		if err := s.ctx.Err(); err != nil {
			return t.Change{}, err
		}
		v, err := s.poll(ctx)
		if err != nil {
			return t.Change{}, err
		}
		if v != nil {
			s.pos++
			v.Cursor = s.store.prefix(s.project) + strconv.FormatInt(s.pos, 10)
			return *v, nil
		}
		select {
		case <-ctx.Done():
			return t.Change{}, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
