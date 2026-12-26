package runner

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func fixture(t *testing.T) Profile {
	repo := t.TempDir()
	git := func(args ...string) string {
		cmd := exec.Command("/usr/bin/git", args...)
		cmd.Dir = repo
		cmd.Env = []string{"HOME=" + repo, "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1"}
		out, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatal(e, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--template=")
	if e := os.WriteFile(filepath.Join(repo, "file.txt"), []byte("original\n"), 0600); e != nil {
		t.Fatal(e)
	}
	git("add", "file.txt")
	git("-c", "user.name=fixture", "-c", "user.email=test@invalid", "commit", "-m", "fixture")
	sha := git("rev-parse", "HEAD")
	if e := os.WriteFile(filepath.Join(repo, "file.txt"), []byte("private uncommitted"), 0600); e != nil {
		t.Fatal(e)
	}
	return Profile{Version: 1, ProjectID: "p", Repository: repo, Commit: sha, Argv: []string{"/usr/bin/tee", "file.txt"}, VerifyArgv: []string{"/usr/bin/grep", "verified", "file.txt"}, Paths: []string{"file.txt"}, TimeoutMS: 10000, Isolation: "trusted"}
}
func TestPinnedPatch(t *testing.T) {
	for _, mode := range []string{"trusted", "system"} {
		if mode == "system" && runtime.GOOS != "darwin" {
			continue
		}
		t.Run(mode, func(t *testing.T) {
			p := fixture(t)
			p.Isolation = mode
			if e := p.Validate(""); e != nil {
				t.Fatal(e)
			}
			root, e := os.MkdirTemp(t.TempDir(), "work-a-")
			if e != nil {
				t.Fatal(e)
			}
			r := p.Execute(t.Context(), root, []byte("verified\n"))
			if r.Reason != "passed" || r.SHA256 == "" || r.Seal == "" {
				t.Fatal(r)
			}
			patch, e := os.ReadFile(filepath.Join(root, "result.patch"))
			if e != nil || !strings.Contains(string(patch), "-original") || strings.Contains(string(patch), "private") {
				t.Fatal(string(patch), e)
			}
			data, e := os.ReadFile(filepath.Join(p.Repository, "file.txt"))
			if e != nil || string(data) != "private uncommitted" {
				t.Fatal(e)
			}
			if Cleanup(root, "other", r.Seal) {
				t.Fatal("wrong owner")
			}
			if mode == "trusted" {
				if e = os.WriteFile(filepath.Join(root, "work", "new"), []byte("preserve"), 0600); e != nil {
					t.Fatal(e)
				}
				if Cleanup(root, "a", r.Seal) {
					t.Fatal("deleted unknown change")
				}
			} else if !Cleanup(root, "a", r.Seal) {
				t.Fatal("failed to release")
			}
		})
	}
}
func TestRefusals(t *testing.T) {
	p := fixture(t)
	for _, tc := range []struct {
		name, reason string
		change       func(*Profile)
	}{
		{"missing commit", "checkout_failed", func(p *Profile) { p.Commit = strings.Repeat("0", 40) }},
		{"scope", "unsafe_changes", func(p *Profile) { p.Paths = []string{"other"} }},
		{"verify", "verification_failed", func(p *Profile) { p.VerifyArgv = []string{"/usr/bin/false"} }},
		{"secret", "unsafe_changes", func(p *Profile) { t.Setenv("FORGE_TEST_KEY", "verified"); p.EnvAllow = []string{"FORGE_TEST_KEY"} }},
		{"timeout", "timeout_or_stop", func(p *Profile) { p.Argv = []string{"/bin/sleep", "10"} }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := p
			tc.change(&q)
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			r := q.Execute(ctx, t.TempDir(), []byte("verified\n"))
			if r.Reason != tc.reason || r.Seal != "" {
				t.Fatal(r)
			}
		})
	}
	p.Isolation = "invalid"
	if p.Validate("") == nil {
		t.Fatal("bad isolation accepted")
	}
}

func TestSystemIsolationDeniesOutsideWrite(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("requires macOS sandbox-exec")
	}
	p := fixture(t)
	p.Isolation = "system"
	outside := filepath.Join(t.TempDir(), "forbidden")
	p.Argv = []string{"/usr/bin/tee", "file.txt", outside}
	r := p.Execute(t.Context(), t.TempDir(), []byte("verified\n"))
	if r.Reason != "contractor_failed" {
		t.Fatal(r)
	}
	if _, e := os.Lstat(outside); !os.IsNotExist(e) {
		t.Fatal("outside sandbox write", e)
	}
}
func TestNoFallback(t *testing.T) {
	p := fixture(t)
	p.Isolation = "unavailable"
	root := t.TempDir()
	if p.invoke(t.Context(), root, filepath.Join(root, "home"), p.Argv, []byte("never")) == nil {
		t.Fatal("unisolated execution")
	}
	if _, e := os.Stat(filepath.Join(root, "file.txt")); !os.IsNotExist(e) {
		t.Fatal("unexpected output")
	}
}

func TestOutputLimit(t *testing.T) {
	var out limited
	if _, e := io.Copy(&out, strings.NewReader(strings.Repeat("x", 4<<20+1))); e == nil {
		t.Fatal("oversized Git output accepted")
	}
}
