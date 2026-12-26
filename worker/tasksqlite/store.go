// Package tasksqlite implements the v1 task authority for a trusted local installation.
// Pass Catalog/Editor to the panel and ForWorker(id) to each executor.
package tasksqlite

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	t "forge.local/contracts/taskservice/v1"
	_ "modernc.org/sqlite"
)

type Store struct {
	db               *sql.DB
	authority, owner string
	checkQueue       func(string) error
}

var _ t.TaskService = (*Store)(nil)
var id = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

// Retain the package names for existing callers.
var ErrDependency = t.ErrInvalidDependency
var ErrInvalid = t.ErrInvalidRequest

func Open(path string) (*Store, error) {
	dsn := ":memory:"
	if path != ":memory:" {
		p, e := filepath.Abs(path)
		if e != nil {
			return nil, e
		}
		dsn = (&url.URL{Scheme: "file", Path: p}).String()
	}
	db, e := sql.Open("sqlite", dsn+"?_txlock=immediate&_pragma=busy_timeout(3000)")
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	_, e = db.Exec(`
 CREATE TABLE IF NOT EXISTS dataset(singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL);
 INSERT OR IGNORE INTO dataset VALUES (1,lower(hex(randomblob(16))));
 CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, root TEXT, cards BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY, project TEXT, event BLOB);
 CREATE INDEX IF NOT EXISTS journal ON changes(project,seq);
 CREATE TABLE IF NOT EXISTS intents(actor TEXT, k TEXT, fingerprint BLOB, result BLOB, PRIMARY KEY(actor,k));
 CREATE TABLE IF NOT EXISTS grants(attempt TEXT PRIMARY KEY, data BLOB, outcome BLOB);
 `)
	s := &Store{db: db}
	if e == nil {
		e = db.QueryRow("SELECT authority FROM dataset").Scan(&s.authority)
	}
	if e != nil {
		db.Close()
		return nil, e
	}
	return s, nil
}

// WithQueueCheck restricts new enqueue intents on this local editor.
// The callback must only inspect local policy and must not re-enter SQLite.
// Replays read the original receipt before consulting current policy.
func (s *Store) WithQueueCheck(check func(string) error) *Store {
	editor := *s
	editor.checkQueue = check
	return &editor
}

func (s *Store) Close() error                   { return s.db.Close() }
func (s *Store) ForWorker(worker string) *Store { copy := *s; copy.owner = worker; return &copy }
func (s *Store) AuthorityID(ctx context.Context) (string, error) {
	return s.authority, s.db.PingContext(ctx)
}

// Every mutation starts under BEGIN IMMEDIATE, including deduplication and grant checks.
func write[T any](ctx context.Context, s *Store, w t.Write, input any, fn func(*sql.Tx) (T, error)) (out T, err error) {
	if w.ActorID == "" || w.IdempotencyKey == "" {
		return out, ErrInvalid
	}
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return out, e
	}
	defer tx.Rollback()
	body, e := json.Marshal(input)
	if e != nil {
		return out, e
	}
	fp := sha256.Sum256(body)
	var prev, resp []byte
	e = tx.QueryRow("SELECT fingerprint,result FROM intents WHERE actor=? AND k=?", w.ActorID, w.IdempotencyKey).Scan(&prev, &resp)
	if e == nil {
		if !slices.Equal(prev, fp[:]) {
			return out, t.ErrKeyReuse
		}
		err = json.Unmarshal(resp, &out)
		return
	}
	if !errors.Is(e, sql.ErrNoRows) {
		return out, e
	}
	out, e = fn(tx)
	if e != nil {
		return out, e
	}
	resp, e = json.Marshal(out)
	if e != nil {
		return out, e
	}
	if _, e = tx.Exec("INSERT INTO intents VALUES(?,?,?,?)", w.ActorID, w.IdempotencyKey, fp[:], resp); e != nil {
		return out, e
	}
	if tx.Commit() != nil {
		return out, t.ErrUnknown
	}
	return out, nil
}

// RegisterProject is a local administration extension, outside Editor.
func (s *Store) RegisterProject(ctx context.Context, w t.Write, p, root string) (t.Project, error) {
	return write(ctx, s, w, []string{"register", p, root}, func(tx *sql.Tx) (t.Project, error) {
		if !id.MatchString(p) {
			return t.Project{}, ErrInvalid
		}
		r, e := tx.Exec("INSERT OR IGNORE INTO projects VALUES(?,?, '{}')", p, root)
		if e == nil {
			if n, _ := r.RowsAffected(); n == 0 {
				var old string
				if e = tx.QueryRow("SELECT root FROM projects WHERE id=?", p).Scan(&old); e == nil && old != root {
					e = t.ErrState
				}
			}
		}
		return t.Project{ProjectID: p, Name: p}, e
	})
}

type cards map[string]t.Task

func load(tx *sql.Tx, p string) (cards, error) {
	var b []byte
	e := tx.QueryRow("SELECT cards FROM projects WHERE id=?", p).Scan(&b)
	if errors.Is(e, sql.ErrNoRows) {
		return nil, t.ErrNotFound
	}
	if e != nil {
		return nil, e
	}
	var c cards
	e = json.Unmarshal(b, &c)
	return c, e
}
func (c cards) persist(tx *sql.Tx, v t.Task, del bool) error {
	if del {
		delete(c, v.TaskID)
	} else {
		c[v.TaskID] = v
	}
	b, e := json.Marshal(c)
	if e != nil {
		return e
	}
	if _, e = tx.Exec("UPDATE projects SET cards=? WHERE id=?", b, v.ProjectID); e != nil {
		return e
	}
	event, _ := json.Marshal(t.Change{Key: v.Key, Revision: v.Revision, Deleted: del})
	_, e = tx.Exec("INSERT INTO changes(project,event) VALUES(?,?)", v.ProjectID, event)
	return e
}

func (c cards) ready(v t.Task) bool {
	for _, d := range v.Fields.DependsOn {
		if c[d].Status != "done" {
			return false
		}
	}
	return true
}
func (c cards) validate(v t.Task) error {
	f := v.Fields
	if strings.TrimSpace(f.Title) == "" || utf8.RuneCountInString(f.Title) > 512 || utf8.RuneCountInString(f.Description) > 16384 {
		return ErrInvalid
	}
	for _, a := range f.Criteria {
		if strings.TrimSpace(a) == "" || utf8.RuneCountInString(a) > 1024 {
			return ErrInvalid
		}
	}
	seen := map[string]bool{}
	todo := slices.Clone(f.DependsOn)
	for len(todo) > 0 {
		i := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		if i == v.TaskID || c[i].TaskID == "" {
			return ErrDependency
		}
		if !seen[i] {
			seen[i] = true
			todo = append(todo, c[i].Fields.DependsOn...)
		}
	}
	return nil
}

func (s *Store) edit(ctx context.Context, w t.Write, op string, k t.Key, rev uint64, f t.Fields) (t.Task, error) {
	return write(ctx, s, w, []any{op, k, rev, f}, func(tx *sql.Tx) (t.Task, error) {
		c, e := load(tx, k.ProjectID)
		if e != nil {
			return t.Task{}, e
		}
		v, ok := c[k.TaskID]
		if op == "create" {
			k.TaskID = "t" + rand.Text()
			v = t.Task{Key: k, Status: "pending"}
		} else if !ok {
			return v, t.ErrNotFound
		}
		if v.Revision != rev {
			return t.Task{}, t.ErrConflict
		}
		// A completed prerequisite must still describe the work that passed.
		if v.Status == "running" || (op == "replace" && v.Status == "done") {
			return t.Task{}, t.ErrState
		}
		switch op {
		case "create", "replace":
			v.Fields = f
			if e = c.validate(v); e != nil {
				return t.Task{}, e
			}
			if v.Status == "queued" && !c.ready(v) {
				v.Status = "blocked"
			}
			if v.Status == "blocked" && c.ready(v) {
				v.Status = "pending"
			}
		case "delete":
			for _, other := range c {
				if slices.Contains(other.Fields.DependsOn, v.TaskID) {
					return t.Task{}, ErrDependency
				}
			}
		case "queue":
			if v.Status != "pending" && v.Status != "failed" {
				return t.Task{}, t.ErrState
			}
			if s.checkQueue != nil {
				if err := s.checkQueue(k.ProjectID); err != nil {
					return t.Task{}, err
				}
			}
			v.Generation++
			v.Status = "queued"
			if !c.ready(v) {
				v.Status = "blocked"
			}
		}
		v.Revision++
		return v, c.persist(tx, v, op == "delete")
	})
}
func (s *Store) Create(ctx context.Context, w t.Write, p string, f t.Fields) (t.Task, error) {
	return s.edit(ctx, w, "create", t.Key{ProjectID: p}, 0, f)
}
func (s *Store) Replace(ctx context.Context, w t.Write, k t.Key, r uint64, f t.Fields) (t.Task, error) {
	return s.edit(ctx, w, "replace", k, r, f)
}
func (s *Store) Delete(ctx context.Context, w t.Write, k t.Key, r uint64) error {
	_, e := s.edit(ctx, w, "delete", k, r, t.Fields{})
	return e
}
func (s *Store) Enqueue(ctx context.Context, w t.Write, k t.Key, r uint64) (t.Task, error) {
	return s.edit(ctx, w, "queue", k, r, t.Fields{})
}

func (s *Store) Get(ctx context.Context, k t.Key) (t.Task, error) {
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return t.Task{}, e
	}
	defer tx.Rollback()
	c, e := load(tx, k.ProjectID)
	if e != nil {
		return t.Task{}, e
	}
	v, ok := c[k.TaskID]
	if !ok {
		return v, t.ErrNotFound
	}
	return v, nil
}

func page[T any](p t.Page, items []T, snap string) ([]T, string, error) {
	start := 0
	if p.PageToken != "" {
		prefix, offset, ok := strings.Cut(p.PageToken, ".")
		n, e := strconv.Atoi(offset)
		if !ok || prefix != snap || e != nil || n < 1 || n >= len(items) {
			return nil, "", t.ErrExpired
		}
		start = n
	}
	limit := p.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit < len(items)-start {
		return items[start : start+limit], snap + "." + strconv.Itoa(start+limit), nil
	}
	return items[start:], "", nil
}
func (s *Store) Projects(ctx context.Context, p t.Page) (out t.Projects, e error) {
	rows, e := s.db.QueryContext(ctx, "SELECT id FROM projects ORDER BY id")
	if e != nil {
		return
	}
	defer rows.Close()
	items := []t.Project{}
	for rows.Next() {
		var name string
		if e = rows.Scan(&name); e != nil {
			return
		}
		items = append(items, t.Project{ProjectID: name, Name: name})
	}
	if e = rows.Err(); e != nil {
		return
	}
	out.Items, out.NextPageToken, e = page(p, items, s.authority+"-"+strconv.Itoa(len(items)))
	return
}
func (s *Store) prefix(p string) string {
	return fmt.Sprintf("%x-", sha256.Sum256([]byte(s.authority+"/"+p)))
}
func (s *Store) List(ctx context.Context, project string, p t.Page) (out t.Tasks, e error) {
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return
	}
	defer tx.Rollback()
	c, e := load(tx, project)
	if e != nil {
		return
	}
	var pos int64
	if e = tx.QueryRow("SELECT coalesce(max(seq),0) FROM changes WHERE project=?", project).Scan(&pos); e != nil {
		return
	}
	out.Cursor = s.prefix(project) + strconv.FormatInt(pos, 10)
	items := make([]t.Task, 0, len(c))
	for _, v := range c {
		items = append(items, v)
	}
	slices.SortFunc(items, func(a, b t.Task) int { return strings.Compare(a.TaskID, b.TaskID) })
	out.Items, out.NextPageToken, e = page(p, items, out.Cursor)
	return
}

type subscription struct {
	*Store
	project string
	pos     int64
	ctx     context.Context
	cancel  context.CancelFunc
}

func (s *Store) Watch(ctx context.Context, p, after string) (t.Subscription, error) {
	offset, ok := strings.CutPrefix(after, s.prefix(p))
	n, e := strconv.ParseInt(offset, 10, 64)
	if after == "" {
		n = 0
	} else if !ok || e != nil || n < 0 {
		return nil, t.ErrExpired
	}
	var exists bool
	if e = s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM projects WHERE id=?) AND (?=0 OR EXISTS(SELECT 1 FROM changes WHERE project=? AND seq=?))", p, n, p, n).Scan(&exists); e != nil {
		return nil, e
	}
	if !exists {
		return nil, t.ErrExpired
	}
	c, cancel := context.WithCancel(ctx)
	return &subscription{s, p, n, c, cancel}, nil
}
func (s *subscription) Close() error { s.cancel(); return nil }
func (s *subscription) Next(ctx context.Context) (out t.Change, e error) {
	for {
		if s.ctx.Err() != nil {
			return out, s.ctx.Err()
		}
		var b []byte
		e = s.db.QueryRowContext(ctx, "SELECT seq,event FROM changes WHERE project=? AND seq>? ORDER BY seq LIMIT 1", s.project, s.pos).Scan(&s.pos, &b)
		if e == nil {
			e = json.Unmarshal(b, &out)
			out.Cursor = s.prefix(s.project) + strconv.FormatInt(s.pos, 10)
			return
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return
		}
		select {
		case <-ctx.Done():
			return out, ctx.Err()
		case <-s.ctx.Done():
			return out, s.ctx.Err()
		case <-time.After(60 * time.Millisecond):
		}
	}
}

// ProjectRoot is local metadata, deliberately absent from the shared Catalog.
func (s *Store) ProjectRoot(ctx context.Context, id string) (string, error) {
	var root string
	err := s.db.QueryRowContext(ctx, "SELECT root FROM projects WHERE id=?", id).Scan(&root)
	return root, err
}
