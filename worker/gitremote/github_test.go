package gitremote

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"forge.local/worker/projectprofile"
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
	a := socketAccess(t, Alias{"selected", "https://github.com/demo/fixture.git", true})
	b := Binding{Project: "demo", Head: "forge/test", Base: "main", Initial: strings.Repeat("c", 40)}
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
			p.Base.SHA = b.Initial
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
	source := b.Initial
	release := publication{access: a, binding: b, client: c, git: func(args ...string) (string, error) {
		if strings.Join(args, " ") != "ls-remote --heads @remote refs/heads/main refs/heads/forge/test" {
			t.Fatalf("unexpected command: %v", args)
		}
		refs := commit + "\trefs/heads/forge/test"
		if source != "" {
			refs += "\n" + source + "\trefs/heads/main"
		}
		return refs, nil
	}}
	act := func(write bool) (string, error) { return release.pullRequest(t.Context(), b.Initial, commit, write) }
	for _, moved := range []string{"", strings.Repeat("d", 40)} {
		source = moved
		if _, e := act(true); !errors.Is(e, ErrConflict) || NotSent(e) || posts != 0 {
			t.Fatal("PR created on changed or missing base")
		}
	}
	source = b.Initial
	if _, e := act(true); e == nil || NotSent(e) || posts != 1 {
		t.Fatal(e)
	}
	if evidence, e := act(false); e != nil || evidence != "https://github.com/demo/fixture/pull/12 "+commit || posts != 1 {
		t.Fatal(e, evidence)
	}
	for _, moved := range []string{"", strings.Repeat("d", 40)} {
		remote[0].Base.SHA = b.Initial
		source = moved
		if _, e := act(false); !errors.Is(e, ErrConflict) || posts != 1 {
			t.Fatal("confirmed stale API data against changed Git refs")
		}
		source = b.Initial
		remote[0].Base.SHA = moved
		if _, e := act(false); !errors.Is(e, ErrConflict) || posts != 1 {
			t.Fatal("confirmed PR with missing or different base")
		}
	}
	remote[0].Base.SHA = b.Initial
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
	next := strings.Repeat("e", 40)
	remote[0].Head.Repo.FullName = a.slug()
	remote[0].Head.SHA = next
	if evidence, e := release.pullRequest(t.Context(), commit, next, true); e != nil || evidence != "https://github.com/demo/fixture/pull/12 "+next || posts != 1 {
		t.Fatal("chain failed to reuse existing PR", e)
	}
	remote = nil
	if _, e := release.pullRequest(t.Context(), commit, next, true); !errors.Is(e, ErrConflict) || posts != 1 {
		t.Fatal("missing PR replaced on a later delivery")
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
	if err := os.WriteFile(filepath.Join(dir, "READY"), []byte("v1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	snapshot, err := projectprofile.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !b.registered(snapshot) {
		t.Fatal("original destination not recognized")
	}
	b.Repository = "https://github.com/acme/other.git"
	if b.registered(snapshot) {
		t.Fatal("substituted destination")
	}
}

func TestPushRequiresPinnedBase(t *testing.T) {
	initial, first, next, other := strings.Repeat("a", 40), strings.Repeat("b", 40), strings.Repeat("c", 40), strings.Repeat("d", 40)
	b := Binding{Project: "demo", Head: "forge/test", Base: "main", Initial: initial}
	a := socketAccess(t, Alias{"selected", "https://github.com/demo/fixture.git", true})
	for _, tc := range []struct {
		name, parent, commit, source, afterRead string
		wantPush                                bool
	}{
		{"initial", initial, first, initial, initial, true},
		{"continued", first, next, initial, initial, true},
		{"moved", initial, first, other, other, false},
		{"deleted", first, next, "", "", false},
		{"moved during PR read", first, next, initial, other, false},
		{"deleted during PR read", initial, first, initial, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source, head := tc.source, tc.parent
			if head == initial {
				head = ""
			}
			pushes := 0
			c := &http.Client{Transport: appTransport(func(r *http.Request) (*http.Response, error) {
				if r.Method != "GET" {
					t.Fatal("unexpected API write")
				}
				prs := []pull{}
				if head != "" {
					pr := pull{Number: 12, State: "open"}
					pr.Head.Ref, pr.Head.SHA, pr.Head.Repo.FullName = b.Head, head, a.slug()
					pr.Base.Ref, pr.Base.SHA, pr.Base.Repo.FullName = b.Base, initial, a.slug()
					prs = append(prs, pr)
				}
				source = tc.afterRead
				data, _ := json.Marshal(prs)
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
			})}
			p := publication{access: a, binding: b, client: c, git: func(args ...string) (string, error) {
				switch args[0] {
				case "ls-remote":
					var lines []string
					if source != "" {
						lines = append(lines, source+"\trefs/heads/main")
					}
					if head != "" {
						lines = append(lines, head+"\trefs/heads/forge/test")
					}
					return strings.Join(lines, "\n"), nil
				case "rev-parse":
					return tc.parent, nil
				case "-c":
					if args[2] != "push" || args[len(args)-1] != tc.commit+":refs/heads/forge/test" {
						t.Fatalf("unexpected push: %v", args)
					}
					pushes++
					head = tc.commit
					return "", io.ErrUnexpectedEOF
				}
				t.Fatalf("unexpected command: %v", args)
				return "", nil
			}}
			_, err := p.branch(t.Context(), tc.parent, tc.commit, true)
			if !tc.wantPush {
				if !errors.Is(err, ErrConflict) || NotSent(err) || pushes != 0 {
					t.Fatal("base drift must stop push", err, pushes)
				}
				return
			}
			if !errors.Is(err, io.ErrUnexpectedEOF) || NotSent(err) || pushes != 1 {
				t.Fatal(err, pushes)
			}
			source = other // an unrelated later change cannot erase an observed push
			got, err := p.branch(t.Context(), tc.parent, tc.commit, false)
			if err != nil || got != "refs/heads/forge/test "+tc.commit || pushes != 1 {
				t.Fatal(got, err, pushes)
			}
		})
	}
}

func TestCreatePullRequestValidationFailure(t *testing.T) {
	a := socketAccess(t, Alias{"example", "https://github.com/team/demo.git", true})
	for _, code := range []int{201, 422, 403, 502} {
		c := &http.Client{Transport: appTransport(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader("private server message"))}, nil
		})}
		for _, body := range [][]byte{nil, []byte("{}")} {
			err := a.api(t.Context(), c, "", body, &pull{})
			if err == nil || NotSent(err) || strings.Contains(err.Error(), "private") || errors.Is(err, ErrPRRejected) != (code == 422 && body != nil) {
				t.Fatalf("status %d: %v", code, err)
			}
		}
	}
}

func TestRunNotSent(t *testing.T) {
	b := Binding{"demo", "selected", "https://github.com/team/demo.git", "main", "forge/test", strings.Repeat("a", 40)}
	root := filepath.Join(t.TempDir(), b.Project)
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	profile := map[string]string{"projectId": b.Project, "accessId": b.AccessID, "repository": b.Repository, "branch": b.Base, "remoteBranch": b.Head, "commit": b.Initial}
	for file, data := range map[string][]byte{
		"READY": []byte("v1\n"), "github.json": appJSON(t, b),
		"receipt.json": appJSON(t, map[string]any{"Profile": profile}),
	} {
		if err := os.WriteFile(filepath.Join(root, file), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	run := func(action, head string, apply bool) error {
		_, err := Run(t.Context(), action, b.Project, filepath.Join(root, "work.git"), head, b.Initial, strings.Repeat("b", 40), apply)
		return err
	}
	writePolicy(t)
	if err := run("branch", "forge/other", true); !errors.Is(err, ErrConflict) || NotSent(err) {
		t.Fatal("invalid binding", err)
	}
	for _, action := range []string{"branch", "pull_request"} {
		for _, apply := range []bool{false, true} {
			err := run(action, b.Head, apply)
			if !errors.Is(err, unavailable) || NotSent(err) != apply {
				t.Fatalf("no policy %s apply=%v: %v", action, apply, err)
			}
		}
	}

	// Lose a token response locally. Its durable barrier blocks both scopes.
	app, _ := testApp(t, false)
	dir := appState(t)
	a := Access{Alias: Alias{b.AccessID, b.Repository, true}, App: &app}
	writePolicy(t, a)
	_, lost := app.issue(t.Context(), "team/demo", "pr-read", appTransport(func(r *http.Request) (*http.Response, error) {
		r.Body.Close()
		return nil, io.ErrUnexpectedEOF
	}))
	if !errors.Is(lost, ErrAppTokenUnknown) || NotSent(lost) {
		t.Fatal("token outcome", lost)
	}
	for _, action := range []string{"branch", "pull_request"} {
		for _, apply := range []bool{false, true} {
			err := run(action, b.Head, apply)
			if !errors.Is(err, ErrAppTokenUnknown) || NotSent(fmt.Errorf("run: %w", err)) != apply {
				t.Fatalf("token barrier %s apply=%v: %v", action, apply, err)
			}
			if NotSent(errors.Join(err, io.ErrUnexpectedEOF)) {
				t.Fatal("ambiguous aggregate accepted")
			}
		}
	}
	if _, err := a.git(t.Context(), root, "push", "--no-such-option"); !errors.Is(err, ErrAppTokenUnknown) || !NotSent(err) {
		t.Fatal("blocked push token", err)
	}
	client := &http.Client{Transport: appTransport(func(*http.Request) (*http.Response, error) {
		t.Fatal("unexpected POST")
		return nil, nil
	})}
	if err := a.api(t.Context(), client, "", []byte("{}"), &pull{}); !errors.Is(err, ErrAppTokenUnknown) || !NotSent(err) {
		t.Fatal("blocked PR write token", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
		t.Fatal("token barrier lost", err)
	}
}

func TestNotSentGitStartBoundary(t *testing.T) {
	a := socketAccess(t, Alias{"selected", "https://github.com/demo/fixture.git", true})
	dir := t.TempDir()
	// An invalid option and an empty working directory keep Git entirely local.
	for _, path := range []string{filepath.Join(dir, "absent"), dir} {
		_, err := a.git(t.Context(), path, "push", "--no-such-option")
		if !errors.Is(err, unavailable) || NotSent(err) != (path != dir) {
			t.Fatalf("started=%v: %v", path == dir, err)
		}
	}
}

func TestNotSentPreflightAndCancellation(t *testing.T) {
	a := socketAccess(t, Alias{"selected", "https://github.com/demo/fixture.git", true})
	b := Binding{Base: "main", Head: "forge/test", Initial: strings.Repeat("a", 40)}
	commit := strings.Repeat("b", 40)
	p := publication{access: a, binding: b, git: func(args ...string) (string, error) {
		switch args[0] {
		case "ls-remote":
			return b.Initial + "\trefs/heads/main", nil
		case "rev-parse":
			return b.Initial, nil
		}
		t.Fatal("unexpected write")
		return "", nil
	}, client: &http.Client{Transport: appTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" {
			t.Fatal("unexpected POST")
		}
		return nil, io.ErrUnexpectedEOF
	})}}
	for _, apply := range []bool{false, true} {
		_, err := p.branch(t.Context(), b.Initial, commit, apply)
		if !errors.Is(err, unavailable) || NotSent(err) != apply {
			t.Fatal("PR read before push", err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	p.client.Transport = appTransport(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" {
			t.Fatal("POST after cancellation")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("[]"))}, nil
	})
	p.git = func(...string) (string, error) {
		cancel()
		return b.Initial + "\trefs/heads/main\n" + commit + "\trefs/heads/forge/test", nil
	}
	if _, err := p.pullRequest(ctx, b.Initial, commit, true); !errors.Is(err, unavailable) || !NotSent(err) {
		t.Fatal("cancel before POST", err)
	}
}
