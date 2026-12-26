package repositories

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/gateway"
	"forge.local/worker/config"
	"forge.local/worker/office"
	"forge.local/worker/projectprofile"
	"forge.local/worker/tasksqlite"
)

func put(dir, name string, v any) error {
	b, ok := v.([]byte)
	if !ok {
		var err error
		b, err = json.Marshal(v)
		if err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(dir, name), b, 0600)
}
func ready(dir string) bool { p, e := projectprofile.Open(dir); return e == nil && p.Current() }

type lostReply struct {
	*tasksqlite.Store
	writes       int
	publications int
	losePublish  bool
}

func (l *lostReply) WhileIdle(ctx context.Context, id string, publish func() error) error {
	err := l.Store.WhileIdle(ctx, id, publish)
	if err == nil {
		l.publications++
		if l.losePublish {
			l.losePublish = false
			return ts.ErrUnknown
		}
	}
	return err
}

func (l *lostReply) RegisterProject(ctx context.Context, w ts.Write, id, root string) (ts.Project, error) {
	l.writes++
	p, e := l.Store.RegisterProject(ctx, w, id, root)
	if e == nil && l.writes == 1 {
		return ts.Project{}, ts.ErrUnknown
	}
	return p, e
}

func TestRegistrationRecovery(t *testing.T) {
	ctx := t.Context()
	base, err := filepath.EvalSymlinks(t.TempDir())
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(err)
	root := filepath.Join(base, "projects")
	must(os.Mkdir(root, 0700))
	src := filepath.Join(base, "fixtures")
	must(os.Mkdir(src, 0700))
	git := func(dir string, args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + base, "GIT_CONFIG_NOSYSTEM=1"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	git(src, "init", "-b", "source", "--template=")
	change := func(text string) {
		must(os.WriteFile(filepath.Join(src, "a.json"), []byte(text), 0600))
		git(src, "add", "a.json")
		git(src, "-c", "user.name=operator", "-c", "user.email=local@invalid", "commit", "-m", "fixture")
	}
	change("{}")
	sha := git(src, "rev-parse", "HEAD")
	db := filepath.Join(base, "db")
	lib, err := gateway.Open(db)
	must(err)
	defer lib.Close()
	_, err = lib.Change(ctx, "operator", "conn", "a", gateway.Fields{Name: "Fixture", BaseURL: "https://example.org/v1", Model: "demo", Format: gateway.Chat, Enabled: true, KeyRef: "env:FS_DUMMY"}, false)
	must(err)
	_, err = lib.ChangeRoute(ctx, "operator", "save", gateway.Route{ID: "coding", Harness: "opencode", Connections: []string{"a"}, TimeoutSeconds: 600, MaxCalls: 3}, false)
	must(err)
	tasks, err := tasksqlite.Open(filepath.Join(base, "tasks.db"))
	must(err)
	defer tasks.Close()
	reg := &lostReply{Store: tasks}
	p := policy{Harness: "/usr/bin/true", Verify: "/usr/bin/true", Aliases: map[string]string{"fixture": src}, Environments: []preset{{environment: environment{"linux", "Linux", []string{"json"}, []string{"coding"}}, Binary: "/usr/bin/true"}}}
	must(put(base, "policy", p))
	open := func() *Store { s, e := Open(root, filepath.Join(base, "policy"), db, reg, lib); must(e); return s }
	s := open()
	body := map[string]any{"projectId": "example", "repository": "local:fixture", "branch": "source", "environment": "linux", "check": "json", "paths": []string{"a.json"}, "route": "coding", "timeoutSeconds": 120}
	connect := func(key string) (any, error) { return s.Connect(ctx, "admin", key, body) }
	if _, e := connect("k"); !errors.Is(e, ts.ErrUnknown) {
		t.Fatal(e)
	}
	dir := filepath.Join(root, "example")
	if ready(dir) {
		t.Fatal("unconfirmed registration exposed")
	}
	change("[]")
	s = open()
	s.cfg.Verify = "/usr/bin/false"
	if _, e := connect("k"); !errors.Is(e, ts.ErrState) || ready(dir) {
		t.Fatal("obsolete verifier activated", e)
	}
	if _, e := connect("other-key"); !errors.Is(e, ts.ErrState) || ready(dir) {
		t.Fatal("different operation resumed pending registration", e)
	}
	s = open()
	v, e := connect("k")
	must(e)
	if !ready(dir) || v.(profile).Commit != sha || reg.writes != 1 || git(filepath.Join(dir, "work.git"), "rev-parse", "work") != sha {
		t.Fatal("replayed write or moved base")
	}
	_, e = connect("k")
	must(e)
	list, e := s.List(ctx)
	must(e)
	raw, e := json.Marshal(list)
	must(e)
	if strings.Contains(string(raw), base) || !strings.Contains(string(raw), sha) {
		t.Fatal(string(raw))
	}
	// A receipt and its execution identity are pinned together. The office
	// database lives in the project root and survives revisions.
	var runtime config.Config
	runtime.Worker.DataDir = base
	before, err := runtime.Project(root, "example")
	must(err)
	first, err := projectprofile.Open(dir)
	must(err)
	var roster office.Config
	must(first.Decode("roster.json", &roster))
	ledger, err := office.Open(filepath.Join(dir, "office"), roster)
	must(err)
	must(ledger.Close())
	body["revision"] = 1
	body["timeoutSeconds"] = 200
	reg.losePublish = true
	if _, e := connect("edit1"); !errors.Is(e, ts.ErrUnknown) {
		t.Fatal(e)
	}
	for i := 0; i < 2; i++ {
		s = open()
		edited, err := connect("edit1")
		must(err)
		if edited.(profile).Revision != 2 || edited.(profile).Commit != sha || reg.writes != 1 {
			t.Fatal("not idempotent")
		}
	}
	if first.Current() || reg.publications != 1 {
		t.Fatal("edit replayed")
	}
	after, err := runtime.Project(root, "example")
	must(err)
	if after.Contractor.TimeoutMS != 200000 || after.Contractor.Digest() == before.Contractor.Digest() || before.Delivery.Identity() != after.Delivery.Identity() {
		t.Fatal("incorrect runtime revision")
	}
	updated, err := projectprofile.Open(dir)
	must(err)
	var policy map[string]any
	must(updated.Decode("dispatch.json", &policy))
	if policy["contractorProfile"] != after.Contractor.Digest() {
		t.Fatal("stale dispatch binding")
	}
	_, err = s.Snapshot(ctx, "example", "")
	must(err)
	if _, err := connect("stale"); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	body["revision"] = 2
	body["branch"] = "other"
	if _, err := connect("move"); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	body["branch"] = "source"
	body["timeoutSeconds"] = 300
	_, e = connect("edit2")
	must(e)
	body["timeoutSeconds"] = 200
	body["revision"] = 1
	s = open()
	old, e := connect("edit1")
	must(e)
	if old.(profile).Revision != 2 || reg.publications != 2 {
		t.Fatal("lost historical reply")
	}
	delete(body, "revision")
	body["timeoutSeconds"] = 120
	old, e = connect("k")
	must(e)
	if old.(profile).Revision != 1 || reg.writes != 1 {
		t.Fatal("registration replayed")
	}
	body["revision"] = 3
	body["timeoutSeconds"] = 310
	card, e := tasks.Create(ctx, ts.Write{ActorID: "operator", IdempotencyKey: "new-card"}, "example", ts.Fields{Title: "test"})
	must(e)
	_, e = tasks.Enqueue(ctx, ts.Write{ActorID: "operator", IdempotencyKey: "enqueue"}, card.Key, card.Revision)
	must(e)
	if _, e = connect("while-busy"); !errors.Is(e, ts.ErrState) {
		t.Fatal(e)
	}
	if leftovers, e := filepath.Glob(filepath.Join(dir, ".staging-*")); e != nil || len(leftovers) > 0 {
		t.Fatal("busy edit left a staged profile", e)
	}
	if revisions, e := filepath.Glob(filepath.Join(dir, ".profile-*")); e != nil || len(revisions) != 3 {
		t.Fatal("busy edit persisted an extra snapshot", e)
	}
	var unchanged registration
	must(readRegistration(dir, &unchanged))
	if unchanged.Profile.Revision != 3 || unchanged.Profile.Timeout != 300 || reg.publications != 2 {
		t.Fatal("busy profile changed")
	}
	delete(body, "revision")
	body["projectId"] = "other"
	if _, e = connect("k"); !errors.Is(e, ts.ErrKeyReuse) {
		t.Fatal(e)
	}
	body["projectId"] = "example"
	body["timeoutSeconds"] = 300
	if _, e = connect("different"); !errors.Is(e, ts.ErrState) {
		t.Fatal(e)
	}
	body["projectId"] = "second"
	body["paths"] = []string{"../a.json"}
	if _, e = connect("unsafe"); !errors.Is(e, ts.ErrInvalidRequest) {
		t.Fatal(e)
	}
	body["paths"] = []string{"a.json"}
	// A named suite uses files pinned in the checkout, disjoint from all
	// allowed outputs. The browser cannot supply the verifier argv.
	p.Environments[0].Checks = append(p.Environments[0].Checks, "suite")
	p.Environments[0].Suites = map[string][]string{"suite": {"test_accept.py"}}
	must(put(base, "policy", p))
	s = open()
	body["check"] = "suite"
	if _, e = connect("missing-test"); !errors.Is(e, ts.ErrInvalidRequest) {
		t.Fatal(e)
	}
	must(os.WriteFile(filepath.Join(src, "test_accept.py"), []byte("# fixture"), 0600))
	git(src, "add", "test_accept.py")
	git(src, "-c", "user.name=operator", "-c", "user.email=local@invalid", "commit", "-m", "suite")
	body["paths"] = []string{"test_accept.py"}
	if _, e = connect("own-test"); !errors.Is(e, ts.ErrInvalidRequest) {
		t.Fatal(e)
	}
	body["paths"] = []string{"a.json"}
	if _, e = connect("approved-suite"); e != nil {
		t.Fatal(e)
	}
	selected, e := projectprofile.Open(filepath.Join(root, "second"))
	must(e)
	profileJSON, e := selected.Read("contractor.json")
	must(e)
	if !strings.Contains(string(profileJSON), `"verifyArgv":["/usr/bin/true","-check","python-unittest","-path","test_accept.py"]`) {
		t.Fatal("wrong verification target")
	}
	// Existing v1 profiles stay readable until the first operator edit.
	// Model the v1 active.json pair separately from the original receipt.
	legacy := filepath.Join(root, "second")
	for _, name := range []string{"receipt.json", "contractor.json", "dispatch.json", "delivery.json", "roster.json"} {
		document, err := selected.Read(name)
		must(err)
		must(put(legacy, name, document))
	}
	var oldRecord registration
	must(selected.Decode("receipt.json", &oldRecord))
	oldRecord.Profile.Revision = 2
	meta, err := json.Marshal(oldRecord)
	must(err)
	must(put(legacy, "active.json", config.ActiveProfile{Registration: meta, Contractor: profileJSON}))
	must(put(legacy, "READY", []byte("v1\n")))
	must(os.RemoveAll(selected.Directory()))
	_, err = runtime.Project(root, "second")
	must(err)
	body["revision"] = 2
	body["timeoutSeconds"] = 150
	oldRecord.Profile.Repository = "local:other"
	badMeta, err := json.Marshal(oldRecord)
	must(err)
	must(put(legacy, "active.json", config.ActiveProfile{Registration: badMeta, Contractor: profileJSON}))
	if _, err = connect("conflict"); !errors.Is(err, ts.ErrState) {
		t.Fatal("legacy target changed", err)
	}
	must(put(legacy, "active.json", config.ActiveProfile{Registration: meta, Contractor: profileJSON}))
	_, err = connect("upgrade")
	must(err)
	migrated, err := projectprofile.Open(legacy)
	must(err)
	if migrated.Legacy() {
		t.Fatal("legacy profile not migrated")
	}
	execution, err := runtime.Project(root, "second")
	must(err)
	if execution.Contractor.TimeoutMS != 150000 {
		t.Fatal("legacy active.json used after migration")
	}
	if _, err = os.Stat(filepath.Join(legacy, "active.json")); err != nil {
		t.Fatal("legacy files removed", err)
	}
	must(os.WriteFile(filepath.Join(migrated.Directory(), "roster.json"), []byte("{}"), 0600))
	if _, err = runtime.Project(root, "second"); err == nil {
		t.Fatal("Worker admitted an inconsistent office")
	}
	if _, err = s.List(ctx); !errors.Is(err, ts.ErrState) {
		t.Fatal("Backend returned damaged metadata", err)
	}
	if s.CheckQueue("second") == nil {
		t.Fatal("queued damaged profile")
	}
	delete(body, "revision")
	body["projectId"], body["check"] = "third", "json"
	must(os.Symlink("/tmp", filepath.Join(src, "link")))
	git(src, "add", "link")
	git(src, "-c", "user.name=operator", "-c", "user.email=local@invalid", "commit", "-m", "link")
	if _, e = connect("linked"); !errors.Is(e, ts.ErrInvalidRequest) {
		t.Fatal(e)
	}
	if ready(filepath.Join(root, "third")) || reg.writes != 2 {
		t.Fatal("unsafe profile admitted")
	}
}

func TestSources(t *testing.T) {
	p := policy{Hosts: []string{"github.com"}}
	for _, u := range []string{"file:///data", "local:/data", "local:unknown", "https://u:p@github.com/u/r", "https://github.com/u/r?access=123", "https://github.com/u/../r", "https://github.com/u/%72", "https://github.com:123/u/r", "https://unapproved.invalid/u/r"} {
		if _, _, e := p.source(u); e == nil {
			t.Errorf("accepted %s", u)
		}
	}
	if _, proto, e := p.source("https://github.com/a/b.git"); e != nil || proto != "https" {
		t.Fatal(e)
	}
}

func TestCheckQueueAfterScopeRevoked(t *testing.T) {
	root, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	dir := filepath.Join(root, "demo")
	if e = os.Mkdir(dir, 0700); e != nil {
		t.Fatal(e)
	}
	s := Store{root: root}
	if s.CheckQueue("unmanaged") != nil || s.CheckQueue("demo") == nil {
		t.Fatal("registration scope")
	}
	u := "https://github.com/acme/demo.git"
	r := registration{Profile: profile{input: input{ProjectID: "demo", Repository: u, AccessID: "office", RemoteBranch: "forge/topic", Branch: "main"}}}
	if put(dir, "receipt.json", r) != nil || put(dir, "READY", []byte("v1\n")) != nil || put(root, "credential", []byte("fixture")) != nil {
		t.Fatal("fixture")
	}
	t.Setenv("FS_GITHUB_POLICY", filepath.Join(root, "policy"))
	for _, allow := range []bool{true, false} {
		entry := map[string]any{"id": "office", "repository": u, "canPublish": allow, "tokenFile": filepath.Join(root, "credential")}
		if put(root, "policy", map[string]any{"accesses": []any{entry}}) != nil {
			t.Fatal("policy")
		}
		if (s.CheckQueue("demo") == nil) != allow {
			t.Fatal(allow)
		}
	}
}
