// Package repositories binds an approved Git snapshot to a local TaskService.
// Project files are data. Only an operator policy can choose host executables.
package repositories

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"syscall"
	"time"

	"forge.local/backend/operations"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/gateway"
	"forge.local/worker/config"
	"forge.local/worker/gitremote"
	"forge.local/worker/projectprofile"
	"forge.local/worker/projectprofile/install"
	"forge.local/worker/strictjson"
)

type environment struct {
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	Checks []string `json:"checks"`
	Routes []string `json:"routes"`
}
type preset struct {
	environment
	Binary       string              `json:"binary"`
	Instructions string              `json:"instructions"`
	Suites       map[string][]string `json:"suites"`
	EnvAllow     []string            `json:"envAllow"`
}
type policy struct {
	Hosts        []string          `json:"hosts"`
	Aliases      map[string]string `json:"aliases"`
	Harness      string            `json:"harness"`
	Verify       string            `json:"verify"`
	Analytics    string            `json:"analytics"`
	Summary      string            `json:"summary"`
	Environments []preset          `json:"environments"`
}
type input struct {
	AccessID     string   `json:"accessId,omitempty"`
	RemoteBranch string   `json:"remoteBranch,omitempty"`
	ProjectID    string   `json:"projectId"`
	Repository   string   `json:"repository"`
	Branch       string   `json:"branch"`
	Environment  string   `json:"environment"`
	Check        string   `json:"check"`
	Route        string   `json:"route"`
	Paths        []string `json:"paths"`
	Timeout      int      `json:"timeoutSeconds"`
}
type profile struct {
	Revision uint64 `json:"revision,omitempty"`
	input
	Commit   string `json:"commit"`
	Delivery string `json:"deliveryBranch"`
	State    string `json:"state"`
}
type registration struct {
	Profile     profile
	Key, Intent string
}
type registry interface {
	WhileIdle(context.Context, string, func() error) error
	RegisterProject(context.Context, ts.Write, string, string) (ts.Project, error)
	ProjectRoot(context.Context, string) (string, error)
}
type Store struct {
	root, db string
	cfg      policy
	tasks    registry
	library  *gateway.Library
}

var id = regexp.MustCompile("^[a-z][a-z0-9_-]{0,40}$")
var commitID = regexp.MustCompile("^[a-f0-9]{40}$")
var envName = regexp.MustCompile("^FS_[A-Z0-9_]+$")

func privateDirectory(path string) bool {
	st, e := os.Lstat(path)
	if e != nil || !st.IsDir() || st.Mode().Perm() != 0700 {
		return false
	}
	stat, ok := st.Sys().(*syscall.Stat_t)
	real, e := filepath.EvalSymlinks(path)
	return ok && int(stat.Uid) == os.Geteuid() && e == nil && real == path
}
func executable(path string) bool {
	st, e := os.Stat(path)
	return filepath.IsAbs(path) && e == nil && st.Mode().IsRegular() && st.Mode().Perm()&0111 != 0
}
func Open(root, settings, db string, tasks registry, lib *gateway.Library) (*Store, error) {
	s := &Store{root: root, db: db, tasks: tasks, library: lib}
	if !privateDirectory(root) || !filepath.IsAbs(db) || lib == nil || tasks == nil || strictjson.Read(settings, &s.cfg) != nil || len(s.cfg.Environments) == 0 || !executable(s.cfg.Harness) || !executable(s.cfg.Verify) {
		return nil, ts.ErrInvalidRequest
	}
	seen := map[string]bool{}
	for _, p := range s.cfg.Environments {
		if !id.MatchString(p.ID) || seen[p.ID] || p.Name == "" || len(p.Checks) == 0 || len(p.Routes) == 0 || !executable(p.Binary) {
			return nil, ts.ErrInvalidRequest
		}
		seen[p.ID] = true
		if p.Instructions != "" {
			info, err := os.Stat(p.Instructions)
			if !filepath.IsAbs(p.Instructions) || err != nil || !info.Mode().IsRegular() {
				return nil, ts.ErrInvalidRequest
			}
		}
		for _, k := range p.EnvAllow {
			if !envName.MatchString(k) || os.Getenv(k) == "" {
				return nil, ts.ErrInvalidRequest
			}
		}
		for _, check := range p.Checks {
			switch check {
			case "python-unittest", "python-syntax", "json", "text":
				if _, ok := p.Suites[check]; ok {
					return nil, ts.ErrInvalidRequest
				}
			default:
				tests := p.Suites[check]
				if !id.MatchString(check) || !validFiles(tests, "python-unittest") {
					return nil, ts.ErrInvalidRequest
				}
			}
		}
	}
	return s, nil
}

func (s *Store) selectPreset(ctx context.Context, in input) (preset, error) {
	for _, p := range s.cfg.Environments {
		if p.ID != in.Environment || !slices.Contains(p.Checks, in.Check) || !slices.Contains(p.Routes, in.Route) {
			continue
		}
		// Eligibility can change between setup and execution. Check the saved
		// harness identity here, leaving availability to the launch-time resolver.
		routes, err := s.library.Routes(ctx)
		if err != nil {
			return preset{}, err
		}
		for _, r := range routes {
			if r.ID == in.Route && r.Harness == "opencode" && in.Timeout-10 <= r.TimeoutSeconds {
				return p, nil
			}
		}
	}
	return preset{}, ts.ErrInvalidRequest
}

func (s *Store) List(ctx context.Context) (any, error) {
	dirs, e := os.ReadDir(s.root)
	if e != nil {
		return nil, e
	}
	items := []profile{}
	for _, d := range dirs {
		if !id.MatchString(d.Name()) || !d.IsDir() {
			continue
		}
		dir := filepath.Join(s.root, d.Name())
		if !privateDirectory(dir) {
			return nil, ts.ErrState
		}
		if _, err := os.Lstat(filepath.Join(dir, "READY")); errors.Is(err, os.ErrNotExist) {
			continue
		}
		var rec registration
		if readRegistration(dir, &rec) != nil || rec.Profile.ProjectID != d.Name() {
			return nil, ts.ErrState
		}
		root, e := s.tasks.ProjectRoot(ctx, d.Name())
		if e != nil || root != filepath.Join(dir, "repo") {
			return nil, ts.ErrState
		}
		items = append(items, rec.Profile)
	}
	envs := []environment{}
	for _, p := range s.cfg.Environments {
		envs = append(envs, p.environment)
	}
	aliases := []gitremote.Alias{}
	accesses, err := gitremote.List()
	if err != nil {
		return nil, ts.ErrUnavailable
	}
	for _, a := range accesses {
		aliases = append(aliases, a.Alias)
	}
	return map[string]any{"items": items, "environments": envs, "accesses": aliases}, nil
}

func digest(v any) string {
	data, _ := json.Marshal(v)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (s *Store) Connect(ctx context.Context, actor, key string, body map[string]any) (any, error) {
	raw, e := json.Marshal(body)
	var request struct {
		input
		Revision uint64 `json:"revision,omitempty"`
	}
	if actor == "" || key == "" || e != nil || json.Unmarshal(raw, &request) != nil || !request.valid() {
		return nil, ts.ErrInvalidRequest
	}
	in := request.input
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	// Serialize registration across operator sessions, including after a
	// Backend restart. Never expose a runnable profile before registration.
	lock, e := os.Open(s.root)
	if e != nil {
		return nil, e
	}
	defer lock.Close()
	if e = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		return nil, ts.ErrUnavailable
	}
	token := digest([]string{actor, key})
	intent := digest(request)
	prior, e := projectprofile.Intent(s.root, token)
	if e != nil {
		return nil, ts.ErrState
	}
	if prior != "" && prior != intent {
		return nil, ts.ErrKeyReuse
	}
	dir := filepath.Join(s.root, in.ProjectID)
	repo := filepath.Join(dir, "repo")
	var rec registration
	if request.Revision != 0 {
		return s.edit(ctx, dir, in, request.Revision, token, intent)
	}
	if _, e = os.Lstat(dir); e == nil {
		if !privateDirectory(dir) {
			return nil, ts.ErrState
		}
	} else if errors.Is(e, os.ErrNotExist) {
		if _, err := s.tasks.ProjectRoot(ctx, in.ProjectID); !errors.Is(err, sql.ErrNoRows) {
			if err != nil {
				return nil, err
			}
			return nil, ts.ErrState
		}
		p, e := s.selectPreset(ctx, in)
		if e != nil {
			return nil, e
		}
		access, e := checkAccess(in)
		if e != nil {
			return nil, e
		}
		source, protocol, e := s.cfg.source(in.Repository)
		if e != nil {
			return nil, e
		}
		if e = projectprofile.RecordIntent(s.root, token, intent); e != nil {
			return nil, e
		}
		prior = intent
		stage, e := os.MkdirTemp(s.root, ".prepare-")
		if e != nil {
			return nil, e
		}
		defer os.RemoveAll(stage)
		sha, e := snapshot(ctx, stage, source, protocol, in.Branch, access)
		if e != nil {
			return nil, e
		}
		rec = registration{profile{1, in, sha, "work", "ready"}, token, intent}
		if e = s.writeProfiles(stage, dir, p, rec); e != nil {
			return nil, e
		}
		if e = os.Rename(stage, dir); e != nil {
			return nil, e
		}
		if e = projectprofile.Sync(s.root); e != nil {
			return nil, ts.ErrUnknown
		}
	} else {
		return nil, e
	}
	selected, e := projectprofile.Open(dir)
	pending := os.IsNotExist(e)
	if pending {
		selected, e = projectprofile.Pending(dir)
	}
	if e != nil || registrationAt(selected, &rec) != nil || rec.Profile.ProjectID != in.ProjectID || !commitID.MatchString(rec.Profile.Commit) {
		return nil, ts.ErrState
	}
	if !pending && rec.Profile.Revision > 1 {
		if prior == "" {
			return nil, ts.ErrState
		}
		return s.replay(ctx, selected, rec, 1, token, intent, repo)
	}
	if rec.Profile.Revision != 1 || rec.Intent != intent || digest(rec.Profile.input) != intent {
		return nil, ts.ErrState
	}
	if pending {
		if prior == "" || rec.Key != token {
			return nil, ts.ErrState
		}
		// An unknown TaskService reply can outlive the operator policy.
		// Do not activate a stale executable or a revoked access on recovery.
		if _, err := checkAccess(in); err != nil {
			return nil, err
		}
		preset, err := s.selectPreset(ctx, in)
		if err != nil {
			return nil, err
		}
		cfg, err := s.contractor(dir, dir, preset, rec)
		if err != nil {
			return nil, err
		}
		expected, err := json.Marshal(cfg)
		if err != nil {
			return nil, err
		}
		raw, err := selected.Read("contractor.json")
		if err != nil || !bytes.Equal(expected, raw) || config.ValidateContractorJSON(raw, dir) != nil {
			return nil, ts.ErrState
		}
	}
	if prior == "" {
		if e = projectprofile.RecordIntent(s.root, token, intent); e != nil {
			return nil, e
		}
	}
	// Reconcile an unknown registration using its original operation key and
	// exact root. Never refetch or move the branch on a lost HTTP response.
	root, e := s.tasks.ProjectRoot(ctx, in.ProjectID)
	if errors.Is(e, sql.ErrNoRows) {
		if !pending {
			return nil, ts.ErrState
		}
		_, e = s.tasks.RegisterProject(ctx, ts.Write{ActorID: "local-admin", IdempotencyKey: "repository-" + rec.Key}, in.ProjectID, repo)
		if e != nil {
			return nil, e
		}
		root, e = s.tasks.ProjectRoot(ctx, in.ProjectID)
	}
	if e != nil {
		return nil, ts.ErrUnknown
	}
	if root != repo {
		return nil, ts.ErrState
	}
	if pending {
		if selected.Activate() != nil {
			return nil, ts.ErrUnknown
		}
	} else if !selected.Current() {
		return nil, ts.ErrUnknown
	}
	return rec.Profile, nil
}

func (s *Store) contractor(stage, dir string, p preset, rec registration) (map[string]any, error) {
	in := rec.Profile
	argv := []string{s.cfg.Harness, "-isolate", "-binary", p.Binary, "-db", s.db, "-route", in.Route, "-require-catalog", "-timeout", fmt.Sprintf("%ds", in.Timeout-10)}
	if p.Instructions != "" {
		argv = append(argv, "-instructions", p.Instructions)
	}
	if s.cfg.Analytics != "" {
		argv = append(argv, "-analytics", s.cfg.Analytics, "-summary", s.cfg.Summary)
	}
	check, targets := in.Check, in.Paths
	if tests, ok := p.Suites[check]; ok {
		check, targets = "python-unittest", tests
		for _, path := range tests {
			info, e := os.Lstat(filepath.Join(stage, "repo", path))
			if e != nil || !info.Mode().IsRegular() || slices.Contains(in.Paths, path) {
				return nil, ts.ErrInvalidRequest
			}
		}
	}
	verify := []string{s.cfg.Verify, "-check", check}
	for _, path := range targets {
		verify = append(verify, "-path", path)
	}
	contractor := map[string]any{"version": 1, "projectId": in.ProjectID, "repository": filepath.Join(dir, "repo"), "commit": in.Commit, "isolation": "trusted", "timeoutMs": in.Timeout * 1000, "paths": in.Paths, "argv": argv, "verifyArgv": verify, "envAllow": p.EnvAllow}
	return contractor, nil
}
func (s *Store) writeProfiles(stage, dir string, p preset, rec registration) error {
	in := rec.Profile
	contractor, e := s.contractor(stage, dir, p, rec)
	if e != nil {
		return e
	}
	raw, e := json.Marshal(contractor)
	if e != nil {
		return e
	}
	meta, e := json.Marshal(rec)
	if e != nil {
		return e
	}
	return install.New(stage, dir, in.target(), meta, raw)
}

func (p profile) target() gitremote.Binding {
	return gitremote.Binding{Project: p.ProjectID, AccessID: p.AccessID, Repository: p.Repository, Base: p.Branch, Head: p.RemoteBranch, Initial: p.Commit}
}

// Snapshot never falls back to another project's office. The dispatcher
// owns creation of the ledger. Reads must wait until it has opened it.
func (s *Store) Snapshot(ctx context.Context, project, workerProfile string) (any, error) {
	if !id.MatchString(project) {
		return nil, ts.ErrNotFound
	}
	dir := filepath.Join(s.root, project)
	state := filepath.Join(dir, "office")
	root, e := s.tasks.ProjectRoot(ctx, project)
	if e != nil || root != filepath.Join(dir, "repo") || !privateDirectory(dir) || !privateDirectory(state) {
		return nil, ts.ErrUnavailable
	}
	selected, err := projectprofile.Open(dir)
	if err != nil {
		return nil, ts.ErrUnavailable
	}
	roster := filepath.Join(selected.Directory(), "roster.json")
	for _, name := range []string{roster, filepath.Join(state, "office.db")} {
		info, err := os.Lstat(name)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
			return nil, ts.ErrUnavailable
		}
	}
	if !selected.Current() {
		return nil, ts.ErrUnavailable
	}
	src, e := operations.Open(project, state, roster, workerProfile, s.library)
	if e != nil {
		return nil, e
	}
	defer src.Close()
	return src.Snapshot(ctx)
}
