package gateway

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestOperatorRoute(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "library.db")
	l, e := Open(path)
	if e != nil {
		t.Fatal(e)
	}
	f := Fields{Name: "Writer", BaseURL: "https://example.invalid/v1", Format: Chat, KeyRef: "env:FS_ROUTE", Model: "first", Enabled: true}
	t.Setenv("FS_ROUTE_BASE_URL", f.BaseURL)
	t.Setenv("FS_ROUTE", "fixture")
	primary, e := l.Change(ctx, "cli", "a", "a", f, false)
	if e != nil {
		t.Fatal(e)
	}
	f.Model = "second"
	if _, e = l.Change(ctx, "cli", "b", "b", f, false); e != nil {
		t.Fatal(e)
	}
	f.Format = Responses
	if _, e = l.Change(ctx, "cli", "c", "c", f, false); e != nil {
		t.Fatal(e)
	}
	r := Route{ID: "writer", Harness: "opencode", Connections: []string{"a", "b"}, FallbackOnLimit: true, MaxCalls: 3, TimeoutSeconds: 30}
	for _, change := range []func(*Route){
		func(x *Route) { x.Harness = "codex" },
		func(x *Route) { x.MaxCalls = 0 },
		func(x *Route) { x.TimeoutSeconds = 86401 },
		func(x *Route) { x.Connections = []string{"a", "a"} },
		func(x *Route) { x.Connections = []string{"a", "c"} },
		func(x *Route) { x.Connections = []string{"a", "missing"} },
	} {
		bad := r
		change(&bad)
		if _, e = l.ChangeRoute(ctx, "cli", "bad", bad, false); e == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	var saved Route
	for range 2 {
		saved, e = l.ChangeRoute(ctx, "cli", "save", r, false)
		if e != nil || saved.Revision != 1 {
			t.Fatal(saved, e)
		}
	}
	if _, e = l.ChangeRoute(ctx, "cli", "save", saved, false); !errors.Is(e, ErrReuse) {
		t.Fatal(e)
	}
	if _, e = l.ChangeRoute(ctx, "cli", "stale", r, false); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	l.Close()
	l, e = Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	routes, e := l.Routes(ctx)
	if e != nil || !reflect.DeepEqual(routes, []Route{saved}) {
		t.Fatal(routes, e)
	}
	_, p, e := l.ResolveRoute(ctx, r.ID)
	if e != nil || len(p) != 2 || p[0].ID != "a" || p[1].ID != "b" {
		t.Fatal(p, e)
	}
	primary.Enabled = false
	primary, e = l.Change(ctx, "editor", "disable", "a", primary.Fields, false)
	if e != nil {
		t.Fatal(e)
	}
	_, p, e = l.ResolveRoute(ctx, r.ID)
	if e != nil || len(p) != 1 || p[0].ID != "b" {
		t.Fatal(p, e)
	}
	primary.Enabled = true
	primary.Model = "substitute"
	if _, e = l.Change(ctx, "editor", "change", "a", primary.Fields, false); e != nil {
		t.Fatal(e)
	}
	if _, _, e = l.ResolveRoute(ctx, r.ID); !errors.Is(e, ErrChanged) {
		t.Fatal(e)
	}
	saved.FallbackOnLimit = false
	saved, e = l.ChangeRoute(ctx, "cli", "approve", saved, false)
	if e != nil {
		t.Fatal(e)
	}
	_, p, e = l.ResolveRoute(ctx, r.ID)
	if e != nil || len(p) != 1 || p[0].Model != "substitute" {
		t.Fatal(p, e)
	}
	if _, e = l.ChangeRoute(ctx, "cli", "remove", saved, true); e != nil {
		t.Fatal(e)
	}
	if _, _, e = l.ResolveRoute(ctx, r.ID); !errors.Is(e, ErrRouteMissing) {
		t.Fatal(e)
	}
	if rows, e := l.Routes(ctx); e != nil || len(rows) != 0 {
		t.Fatal(rows, e)
	}
	if x, e := l.ChangeRoute(ctx, "cli", "restore", r, false); e != nil || x.Revision != 4 {
		t.Fatal(x, e)
	}
}

func TestPrivateCredentialFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(path, []byte("private-fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	c := Connection{ID: "one", Fields: Fields{Name: "Writer", BaseURL: "https://example.invalid/v1", Model: "writer", Format: Chat, KeyRef: "env:FS_PRIVATE_FIXTURE"}}
	t.Setenv("FS_PRIVATE_FIXTURE_FILE", path)
	t.Setenv("FS_PRIVATE_FIXTURE_BASE_URL", "https://other.invalid/v1")
	rejected := func() {
		t.Helper()
		if k, e := c.key(); e != ErrKey || k != "" {
			t.Fatal("file should be rejected")
		}
	}
	rejected()
	t.Setenv("FS_PRIVATE_FIXTURE_BASE_URL", c.BaseURL)
	if k, e := c.key(); e != nil || k != "private-fixture" {
		t.Fatal("key unavailable")
	}
	if err := os.Symlink(path, path+".link"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_PRIVATE_FIXTURE_FILE", path+".link")
	rejected()
	t.Setenv("FS_PRIVATE_FIXTURE_FILE", path)
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	rejected()
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("one\ntwo"), 0600); err != nil {
		t.Fatal(err)
	}
	rejected()
	if err := os.WriteFile(path, []byte("key"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_PRIVATE_FIXTURE", "ambiguous")
	rejected()
}
