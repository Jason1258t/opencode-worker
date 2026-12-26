package gitremote

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writePolicy(t *testing.T, accesses ...Access) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "policy.json")
	data, err := json.Marshal(map[string]any{"accesses": accesses})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_GITHUB_POLICY", path)
}

func socketAccess(t *testing.T, alias Alias) Access {
	t.Helper()
	dir := t.TempDir()
	a := Access{Alias: alias, SSHKey: filepath.Join(dir, "ssh"), KnownHosts: filepath.Join(dir, "hosts"), APISocket: filepath.Join(dir, "api")}
	for _, p := range []string{a.SSHKey, a.KnownHosts} {
		if err := os.WriteFile(p, []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	writePolicy(t, a)
	return a
}

func TestRevokeBetweenInspectionAndPR(t *testing.T) {
	a := socketAccess(t, Alias{"selected", "https://github.com/demo/fixture.git", true})
	b := Binding{Project: "demo", Base: "main", Head: "forge/example", Initial: strings.Repeat("a", 40)}
	commit := strings.Repeat("b", 40)
	reads, writes := 0, 0
	c := &http.Client{Transport: appTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" {
			writes++
			return nil, io.ErrUnexpectedEOF
		}
		reads++
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("[]"))}, nil
	})}
	p := publication{access: a, binding: b, client: c, git: func(...string) (string, error) {
		changed := a
		changed.CanPublish = false
		writePolicy(t, changed)
		return b.Initial + "\trefs/heads/main\n" + commit + "\trefs/heads/forge/example", nil
	}}
	if evidence, err := p.pullRequest(t.Context(), b.Initial, commit, true); evidence != "" || !errors.Is(err, unavailable) || !NotSent(err) || reads != 1 || writes != 0 {
		t.Fatalf("revoked PR: %q, %v, GET=%d POST=%d", evidence, err, reads, writes)
	}
}

func TestRecheckAppIdentity(t *testing.T) {
	app, _ := testApp(t, false)
	a := Access{Alias: Alias{"example", "https://github.com/team/demo.git", true}, App: &app}
	writePolicy(t, a)
	if !a.authorized(true) {
		t.Fatal("valid policy")
	}
	for _, change := range []func(*Access){
		func(v *Access) { v.App.InstallationID++ },
		func(v *Access) { v.App.RepositoryID++ },
		func(v *Access) { v.CanPublish = false },
		func(v *Access) { v.ID = "replacement" },
	} {
		changed := a
		copyApp := app
		changed.App = &copyApp
		change(&changed)
		writePolicy(t, changed)
		if a.authorized(true) || a.authorized(false) {
			t.Fatal("stale capability")
		}
	}
	writePolicy(t)
	if a.authorized(false) {
		t.Fatal("removed policy")
	}
	a.CanPublish = false
	writePolicy(t, a)
	if a.authorized(true) || !a.authorized(false) {
		t.Fatal("read-only access")
	}
}

func TestRevokedGitBeforeCredentialOrProcess(t *testing.T) {
	a := socketAccess(t, Alias{"selected", "https://github.com/demo/fixture.git", true})
	changed := a
	changed.CanPublish = false
	writePolicy(t, changed)
	a.App = &App{} // Reaching issuance would instead return errApp.
	a.SSHKey = ""
	// No repository or remote arguments: these commands must be rejected before
	// starting Git. An unrecognized command must not be treated as a local read.
	for _, op := range [][]string{{"ls-remote"}, {"fetch"}, {"-c", "core.hooksPath=/dev/null", "push"}} {
		if _, err := a.git(t.Context(), t.TempDir(), op...); !errors.Is(err, unavailable) {
			t.Fatalf("stale policy: %v", err)
		}
	}
	if _, err := a.git(t.Context(), t.TempDir(), "clone"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}
