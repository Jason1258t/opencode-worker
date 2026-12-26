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
	"forge.local/worker/tasksqlite"
)

type lostReply struct {
	*tasksqlite.Store
	writes int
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
	must(os.Symlink("/tmp", filepath.Join(src, "link")))
	git(src, "add", "link")
	git(src, "-c", "user.name=operator", "-c", "user.email=local@invalid", "commit", "-m", "link")
	if _, e = connect("linked"); !errors.Is(e, ts.ErrInvalidRequest) {
		t.Fatal(e)
	}
	if ready(filepath.Join(root, "second")) || reg.writes != 1 {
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
