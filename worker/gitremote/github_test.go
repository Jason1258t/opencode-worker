package gitremote

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScopeAndRef(t *testing.T) {
	app, _ := testApp(t, false)
	path := filepath.Join(t.TempDir(), "bindings.json")
	t.Setenv("FS_GITHUB_POLICY", path)
	a := Access{Alias: Alias{"selected", "https://github.com/demo/fixture.git", true}, App: &app}
	save := func() {
		data, e := json.Marshal(map[string]any{"accesses": []Access{a}})
		if e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(path, data, 0600); e != nil {
			t.Fatal(e)
		}
	}
	save()
	if v, e := Lookup("selected", a.Repository); e != nil || v.App == nil {
		t.Fatal(e)
	}
	if _, e := Lookup("selected", "https://github.com/demo/other.git"); e == nil {
		t.Fatal("repository substitution")
	}
	a.TokenFile = app.PrivateKey
	save()
	if _, e := List(); e == nil {
		t.Fatal("ambiguous credentials")
	}
	for _, head := range []string{"main", "refs/heads/forge/a", "forge/../a", "forge/no.lock", "forge/a\n", "forge/", "forge/.hidden", "forge/foo;echo", "forge/a//b"} {
		if ValidTarget("main", head) {
			t.Error(head)
		}
	}
	if !ValidTarget("release-1.0.0", "forge/feature") || ValidTarget("forge/feature", "forge/feature") {
		t.Fatal("invalid source or destination")
	}
}

func TestReadAfterLostPR(t *testing.T) {
	a := Access{Alias: Alias{"selected", "https://github.com/demo/fixture.git", true}, APISocket: "/unused"}
	b := Binding{Project: "demo", Head: "forge/test", Base: "main"}
	commit := strings.Repeat("a", 40)
	var remote []pull
	posts := 0
	c := &http.Client{Transport: appTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/repos/demo/fixture/pulls" {
			t.Fatal("bad path")
		}
		if r.Method == "POST" {
			posts++
			var p pull
			p.Number = 12
			p.State = "open"
			p.Base.Repo.FullName = a.slug()
			p.Head.Repo.FullName = a.slug()
			p.Base.Ref = b.Base
			p.Head.Ref = b.Head
			p.Head.SHA = commit
			remote = []pull{p}
			return nil, io.ErrUnexpectedEOF
		}
		if r.URL.Query().Get("head") != "demo:forge/test" || r.URL.Query().Get("base") != "main" {
			t.Fatal("wrong query")
		}
		data, _ := json.Marshal(append([]pull{}, remote...))
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
	})}
	act := func(write bool) (string, error) { return a.pull(context.Background(), c, b, commit, write) }
	if _, e := act(true); e == nil || posts != 1 {
		t.Fatal(e)
	}
	if evidence, e := act(false); e != nil || evidence != "https://github.com/demo/fixture/pull/12 "+commit || posts != 1 {
		t.Fatal(e, evidence)
	}
	remote[0].Head.SHA = strings.Repeat("b", 40)
	if _, e := act(true); e == nil || posts != 1 {
		t.Fatal("stale PR")
	}
	remote[0].Head.SHA = commit
	remote[0].State = "closed"
	if _, e := act(true); !errors.Is(e, ErrConflict) || posts != 1 {
		t.Fatal("reopened PR")
	}
	remote[0].State = "open"
	remote[0].Head.Repo.FullName = "wrong/repo"
	if _, e := act(true); !errors.Is(e, ErrConflict) || posts != 1 {
		t.Fatal("foreign PR")
	}
}

func TestDeliveryPinnedToOriginalRegistration(t *testing.T) {
	dir := t.TempDir()
	b := Binding{"project", "selected", "https://github.com/acme/demo.git", "main", "forge/test", strings.Repeat("a", 40)}
	profile := map[string]string{"projectId": b.Project, "accessId": b.AccessID, "repository": b.Repository, "branch": b.Base, "remoteBranch": b.Head, "commit": b.Initial}
	raw, _ := json.Marshal(map[string]any{"Profile": profile, "Key": "fixture", "Intent": "create"})
	if err := os.WriteFile(filepath.Join(dir, "receipt.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if !b.registered(dir) {
		t.Fatal("original destination not recognized")
	}
	b.Repository = "https://github.com/acme/other.git"
	if b.registered(dir) {
		t.Fatal("substituted destination")
	}
}
