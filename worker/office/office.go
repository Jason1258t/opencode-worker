// Package office is a policy-bound order ledger. The caller authenticates
// the actor and supplies the trusted roster. Agents never receive the ledger path.
package office

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type Member struct {
	Department string `json:"department"`
	Role       string `json:"role"`
}

// Policy limits what can be requested. It is not a grant to perform the effect.
type Policy struct {
	Capabilities []string `json:"capabilities"`
	Destinations []string `json:"destinations"`
	Caches       []string `json:"caches"`
}

func (p Policy) permits(kind, subject, destination string) bool {
	switch kind {
	case "capability":
		return slices.Contains(p.Capabilities, subject)
	case "delivery":
		return slices.Contains(p.Destinations, destination)
	case "cleanup":
		return slices.Contains(p.Caches, subject)
	default:
		return true
	}
}

type Config struct {
	Policies map[string]Policy            `json:"policies"`
	Memory   bool                         `json:"memory"`
	Obsidian bool                         `json:"obsidian"`
	Projects map[string]map[string]Member `json:"projects"`
}

type Request struct {
	Action      string    `json:"action"`
	Project     string    `json:"project"`
	ID          string    `json:"id,omitempty"`
	Key         string    `json:"key,omitempty"`
	Kind        string    `json:"kind,omitempty"`
	Target      string    `json:"target,omitempty"`
	Destination string    `json:"destination,omitempty"`
	Verdict     string    `json:"verdict,omitempty"`
	Subject     string    `json:"subject,omitempty"`
	Task        string    `json:"task,omitempty"`
	Attempt     string    `json:"attempt,omitempty"`
	Parent      string    `json:"parent,omitempty"`
	Deadline    time.Time `json:"deadline,omitempty"`
	Priority    int       `json:"priority,omitempty"`
	Expected    string    `json:"expected,omitempty"`
	Sources     []string  `json:"sources,omitempty"`
	Text        string    `json:"text,omitempty"`
	Evidence    string    `json:"evidence,omitempty"`
	Scope       string    `json:"scope,omitempty"`
	Exception   bool      `json:"exception,omitempty"`
	Query       string    `json:"query,omitempty"`
	Budget      int       `json:"budget,omitempty"`
}

type Result struct {
	Recovery  *RecoveryPage `json:"recovery,omitempty"`
	Context   *Brief        `json:"context,omitempty"`
	Order     *Order        `json:"order,omitempty"`
	Inbox     []Order       `json:"inbox,omitempty"`
	Notes     []Note        `json:"notes,omitempty"`
	Directory string        `json:"directory,omitempty"`
	Replay    bool          `json:"replay,omitempty"`
}

var (
	ErrDenied   = errors.New("office: access denied")
	ErrInvalid  = errors.New("office: invalid request")
	ErrConflict = errors.New("office: state conflict")
	ErrKeyReuse = errors.New("office: idempotency conflict")
	ErrDisabled = errors.New("office: module disabled")
	ErrExpired  = errors.New("office: deadline exceeded")
	idPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	refPattern  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`)
)

func validText(v string, n int) bool {
	return len(v) <= n && strings.TrimSpace(v) != "" && !strings.ContainsRune(v, 0)
}

type Store struct {
	dir        string
	cfg        Config
	db         *sql.DB
	pg, reader bool
	now        func() time.Time
}

const schema = coreSchema + receiptSchema

const coreSchema = `
create table if not exists cache_objects(
 project text, cache text, name text, size integer not null, identity text not null,
 primary key(project,cache,name));
create table if not exists orders(
 project text, id text, sender text not null, recipient text not null,
 priority integer not null, body text not null, primary key(project,id));
create table if not exists deliveries(
 project text, subject text, destination text, id text, primary key(project,subject,destination));
create table if not exists intents(
 project text, actor text, key text, fingerprint blob not null, primary key(project,actor,key));
create table if not exists notes(
 project text, id text, author text, department text, role text, scope text,
 text text, evidence text, exception integer, archived text not null default '',
 created text, primary key(project,id));
create index if not exists visible on notes(project, archived, scope, department, author);
`

func validatedConfig(cfg Config) (Config, error) {
	if len(cfg.Projects) == 0 {
		return Config{}, ErrInvalid
	}
	projects := make(map[string]map[string]Member)
	for p, members := range cfg.Projects {
		if !idPattern.MatchString(p) {
			return Config{}, ErrInvalid
		}
		projects[p] = make(map[string]Member)
		for id, m := range members {
			if !idPattern.MatchString(id) || !idPattern.MatchString(m.Department) {
				return Config{}, ErrInvalid
			}
			switch m.Role {
			case "contractor", "supervisor", "environment", "acceptance", "delivery", "maintenance", "curator", "publisher", "staff", "researcher":
			default:
				return Config{}, ErrInvalid
			}
			projects[p][id] = m
		}
	}
	cfg.Projects = projects
	policies := make(map[string]Policy)
	for project, policy := range cfg.Policies {
		if _, ok := projects[project]; !ok {
			return Config{}, ErrInvalid
		}
		for _, ids := range [][]string{policy.Capabilities, policy.Destinations, policy.Caches} {
			for _, id := range ids {
				if !refPattern.MatchString(id) {
					return Config{}, ErrInvalid
				}
			}
		}
		policies[project] = Policy{slices.Clone(policy.Capabilities), slices.Clone(policy.Destinations), slices.Clone(policy.Caches)}
	}
	cfg.Policies = policies
	return cfg, nil
}

// Open expects a private operator-owned directory. Reopen with a new roster
// after a membership change. Never leave the old instance available to callers.
func Open(dir string, cfg Config) (*Store, error) {
	if dir == "" || len(cfg.Projects) == 0 {
		return nil, ErrInvalid
	}
	cfg, err := validatedConfig(cfg)
	if err != nil {
		return nil, err
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err = privateDir(abs); err != nil {
		return nil, err
	}
	abs, err = filepath.EvalSymlinks(abs)
	if err != nil {
		return nil, err
	}
	release, err := writer(context.Background(), abs)
	if err != nil {
		return nil, err
	}
	defer release()
	if _, err = os.Lstat(filepath.Join(abs, "office.authority")); !os.IsNotExist(err) {
		return nil, ErrDenied
	}
	path := filepath.Join(abs, "office.db")
	info, err := os.Lstat(path)
	if err == nil && (!info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0) {
		return nil, ErrDenied
	}
	if err != nil {
		if !os.IsNotExist(err) {
			return nil, err
		}
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return nil, e
		}
		if e = f.Close(); e != nil {
			return nil, e
		}
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "_txlock=immediate&_pragma=busy_timeout(3000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=fullfsync(ON)"}
	db, err := sql.Open("sqlite", dsn.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	return &Store{dir: abs, cfg: cfg, db: db, now: func() time.Time { return time.Now().UTC() }}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func privateDir(dir string) error {
	if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
		return err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !fi.IsDir() || fi.Mode().Perm()&0077 != 0 {
		return ErrDenied
	}
	return nil
}

type session struct {
	*Store
	*sql.Tx
	actor   string
	member  Member
	project string
	at      time.Time
}

// Do handles one operation. Deduplication and mutations commit together.
// A repeated intent reads the current state subject to current permissions.
func (s *Store) Do(ctx context.Context, actor string, r Request) (Result, error) {
	if s.reader {
		return Result{}, ErrDenied
	}
	member, ok := s.cfg.Projects[r.Project][actor]
	if !ok {
		return Result{}, ErrDenied
	}
	if r.Action == "desk" {
		return s.workspace(r.Project, actor, member, false, nil)
	}
	readOnly := false
	switch r.Action {
	case "search", "export", "assignment", "recovery", "context", "inbox", "show":
		readOnly = true
	default:
		release, e := s.writeTurn(ctx)
		if e != nil {
			return Result{}, e
		}
		defer release()
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: readOnly})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback()
	x := &session{s, tx, actor, member, r.Project, s.now()}
	var result Result
	switch r.Action {
	case "search", "export":
		result.Notes, err = x.search(r)
		if err == nil && r.Action == "export" {
			return s.workspace(r.Project, actor, member, true, result.Notes)
		}
	case "assignment":
		result.Context, err = x.assignment(r.ID)
	case "recovery":
		result.Recovery, err = x.recovery(r.ID)
	case "context":
		result.Context, err = x.brief()
	case "inbox":
		result.Inbox, err = x.inbox()
	case "show":
		result.Order, err = x.get(r.ID)
	default:
		if !idPattern.MatchString(r.ID) || !refPattern.MatchString(r.Key) {
			return Result{}, ErrInvalid
		}
		body, e := json.Marshal(r)
		if e != nil {
			return Result{}, ErrInvalid
		}
		hash := sha256.Sum256(body)
		if e = x.resource("intent/" + actor + "/" + r.Key); e != nil {
			return Result{}, e
		}
		var old []byte
		e = tx.QueryRow("select fingerprint from intents where project=$1 and actor=$2 and key=$3", r.Project, actor, r.Key).Scan(&old)
		if e == nil {
			if len(old) != 32 || [32]byte(old) != hash {
				return Result{}, ErrKeyReuse
			}
			if r.Action == "remember" {
				if !s.cfg.Memory {
					return Result{}, ErrDisabled
				}
				return Result{Replay: true}, nil
			}
			o, e := x.get(r.ID)
			if e != nil {
				return Result{}, e
			}
			return Result{Order: o, Replay: true}, nil
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return Result{}, e
		}
		if _, e = tx.Exec("insert into intents values($1,$2,$3,$4)", r.Project, actor, r.Key, hash[:]); e != nil {
			return Result{}, e
		}
		switch r.Action {
		case "remember":
			err = x.remember(r)
		case "issue":
			result.Order, err = x.issue(r)
		default:
			if e = s.lockOrder(ctx, tx, r.Project, r.ID); e != nil {
				return Result{}, e
			}
			x.at = s.now()
			result.Order, err = x.step(r)
		}
	}
	if err != nil {
		return Result{}, err
	}
	if err = tx.Commit(); err != nil {
		return Result{}, fmt.Errorf("office: reconcile using original key: %w", err)
	}
	return result, nil
}
