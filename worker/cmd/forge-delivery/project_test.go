package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// Exercise the actual CLI boundaries across merge + release. A missing remote
// opt-in must stop the plan before even the first (local) mutation.
func TestProjectReleaseCLI(t *testing.T) {
	dir := t.TempDir()
	write := func(name, value string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	git := func(args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_ALLOW_PROTOCOL=file"}
		out, err := cmd.Output()
		if err != nil {
			t.Fatal(args, err)
		}
		return string(out)
	}
	git("init", "-q", "--template=", "-b", "main", ".")
	write("file", "original\n")
	git("add", "file")
	git("-c", "user.name=test", "-c", "user.email=test@invalid", "commit", "-qm", "base")
	base := strings.TrimSpace(git("rev-parse", "HEAD"))
	repo := filepath.Join(t.TempDir(), "project.git")
	git("clone", "-q", "--template=", "--bare", "--local", "--no-hardlinks", dir, repo)
	write("file", "expected\n")
	patch := git("diff", "--full-index")
	src := write("result.patch", patch)
	sha := fmt.Sprintf("%x", sha256.Sum256([]byte(patch)))
	var op atomic.Value
	var puts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-fixture" || r.URL.Path != "/site/v1" {
			t.Error("wrong target")
			w.WriteHeader(403)
			return
		}
		if r.Method == "PUT" {
			puts.Add(1)
			data, err := io.ReadAll(r.Body)
			if err != nil || string(data) != patch {
				t.Error("wrong payload")
			}
			op.Store(r.Header.Get("Idempotency-Key"))
			w.WriteHeader(201)
			return
		}
		key := op.Load()
		if key == nil {
			w.Header().Set("X-Forge-Release", "absent")
			w.WriteHeader(404)
			return
		}
		w.Header().Set("X-Forge-Project", "site")
		w.Header().Set("X-Forge-Release", "v1")
		w.Header().Set("X-Forge-Operation", key.(string))
		w.Header().Set("X-Forge-SHA256", sha)
		io.WriteString(w, patch)
	}))
	defer server.Close()
	profile := write("profile.json", fmt.Sprintf(`{"version":1,"projectId":"site","reviewer":"qa","publisher":"ops",
 "patch":{"baseCommit":%q,"files":{"file":"%x"}},
 "steps":[{"kind":"merge","target":%q,"ref":"main"},{"kind":"release","target":%q,"ref":"v1"}]}`, base, sha256.Sum256([]byte("expected\n")), repo, server.URL))
	common := fmt.Sprintf(`"projectId":"site","expiresAt":"2099-12-31T12:00:00Z","sha256":"%s"`, sha)
	review := write("review.json", `{"id":"a","owner":"qa",`+common+`}`)
	order := write("order.json", `{"id":"b","acceptanceId":"a","actions":["merge","release"],"owner":"ops",`+common+`}`)
	call := func(want int, cmd string, args ...string) string {
		t.Helper()
		var out, diagnostic bytes.Buffer
		got := run(t.Context(), append([]string{cmd, "-state", filepath.Join(dir, "state"), "-profile", profile}, args...), &out, &diagnostic)
		if got != want || strings.Contains(out.String()+diagnostic.String(), "test-fixture") {
			t.Fatalf("%s exit %d: %s", cmd, got, diagnostic.String())
		}
		return out.String()
	}
	t.Setenv("FORGE_TEST_RELEASE_SECRET", "test-fixture")
	call(0, "accept", "-actor", "qa", "-order", review, "-package", src, "-reason", "verify")
	call(4, "deliver", "-actor", "ops", "-order", order, "-package", src)
	call(4, "deliver", "-actor", "ops", "-order", order, "-package", src, "-release-endpoint", server.URL+"/other")
	if git("--git-dir="+repo, "rev-parse", "main") != base+"\n" {
		t.Fatal("merge before release authorization")
	}
	args := []string{"-actor", "ops", "-order", order, "-release-endpoint", server.URL, "-release-token-env", "FORGE_TEST_RELEASE_SECRET"}
	result := call(0, "deliver", append(args, "-package", src)...)
	if err := os.Remove(src); err != nil {
		t.Fatal(err)
	}
	if result != call(0, "reconcile", args...) || puts.Load() != 1 || strings.Count(result, `"status":"confirmed"`) != 2 || git("--git-dir="+repo, "show", "main:file") != "expected\n" {
		t.Fatal(result)
	}
}
