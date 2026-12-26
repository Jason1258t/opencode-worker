// Package runner executes an explicitly trusted argv under a bounded supervisor.
// It never interprets task text as a command or inherits the daemon environment.
package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
)

type Profile struct {
	Version                                  int
	ProjectID, Repository, Commit, Isolation string
	Argv, VerifyArgv, Paths, EnvAllow        []string
	TimeoutMS                                int
}

func (p Profile) Digest() string {
	data, _ := json.Marshal(p)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}
func (p *Profile) Validate(base string) error {
	if p.Version != 1 || !regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").MatchString(p.ProjectID) || p.Repository == "" || !regexp.MustCompile("^[a-f0-9]{40}$").MatchString(p.Commit) {
		return errors.New("contractor requires version 1, projectId, local repository and full lowercase commit SHA")
	}
	if _, e := exec.LookPath("/usr/bin/git"); e != nil {
		return errors.New("contractor requires /usr/bin/git")
	}
	if p.TimeoutMS < 100 || p.TimeoutMS > 3600000 {
		return errors.New("contractor timeoutMs must be 100..3600000")
	}
	if p.Isolation != "trusted" && p.Isolation != "system" {
		return errors.New("contractor isolation must be trusted or system")
	}
	if !filepath.IsAbs(p.Repository) {
		p.Repository = filepath.Join(base, p.Repository)
	}
	root, e := filepath.EvalSymlinks(p.Repository)
	if e != nil {
		return errors.New("contractor repository unavailable")
	}
	p.Repository = root
	if info, e := os.Stat(filepath.Join(root, ".git")); e != nil || !info.IsDir() {
		return errors.New("contractor requires a local Git checkout with its own .git directory")
	}
	for _, cmd := range [][]string{p.Argv, p.VerifyArgv} {
		if len(cmd) == 0 || !filepath.IsAbs(cmd[0]) {
			return errors.New("contractor argv and verifyArgv need absolute executable paths")
		}
		info, e := os.Stat(cmd[0])
		if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
			return errors.New("contractor executable unavailable")
		}
	}
	for _, key := range p.EnvAllow {
		if !regexp.MustCompile("^[A-Za-z_][A-Za-z_0-9]*$").MatchString(key) || regexp.MustCompile("^(PATH$|HOME$|LANG$|TMPDIR$|GIT_|LD_|DYLD_)").MatchString(key) || os.Getenv(key) == "" {
			return errors.New("contractor envAllow contains an unavailable or reserved variable")
		}
	}
	if len(p.Paths) == 0 {
		return errors.New("contractor requires a nonempty file allowlist (paths)")
	}
	for _, path := range p.Paths {
		if !filepath.IsLocal(path) || filepath.Clean(path) != path || path == "." || strings.ContainsAny(path, "\r\n") || sensitive.MatchString(path) {
			return errors.New("unsafe contractor output path")
		}
	}
	if p.Isolation == "system" {
		_, e = isolated("/tmp", "/tmp", p.Argv)
		if e != nil {
			return e
		}
	}
	return nil
}

var sensitive = regexp.MustCompile(`(?i)(^|/)(\.git(/|$)|\.env($|\.)|id_(rsa|ed25519)|credentials|[^/]*\.(key|pem|p12)$)`)

func isolated(dir, home string, argv []string) ([]string, error) {
	exe, e := filepath.EvalSymlinks(argv[0])
	if e != nil {
		return nil, e
	}
	var out []string
	switch runtime.GOOS {
	case "darwin":
		const policy = `(version 1)
 (deny default)
 (import "system.sb")
 (allow process-exec process-fork)
 (allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/System") (literal (param "EXEC")))
 (allow file-read* file-write* (subpath (param "WORK")) (subpath (param "HOME")))
 (deny network*)`
		out = []string{"/usr/bin/sandbox-exec", "-D", "WORK=" + dir, "-D", "HOME=" + home, "-D", "EXEC=" + exe, "-p", policy}
	case "linux":
		out = []string{"/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"}
		for _, path := range []string{"/usr", "/lib", "/lib64", "/bin"} {
			if _, e := os.Stat(path); e == nil {
				out = append(out, "--ro-bind", path, path)
			}
		}
		out = append(out, "--ro-bind", exe, argv[0], "--bind", dir, dir, "--bind", home, home, "--chdir", dir, "--")
	default:
		return nil, errors.New("system isolation unsupported")
	}
	if _, e := exec.LookPath(out[0]); e != nil {
		return nil, errors.New("required system isolation unavailable")
	}
	return append(out, argv...), nil
}

// Limit captured Git output. Harness stdout and stderr never enter the journal.
type limited struct{ buffer bytes.Buffer }

func (b *limited) Write(p []byte) (int, error) {
	if b.buffer.Len()+len(p) > 4<<20 {
		return 0, errors.New("output limit")
	}
	return b.buffer.Write(p)
}

type processJournalKey struct{}

// WithProcessJournal brackets each Start with a durable "starting" marker
// and its actual process group. A lost Start reply must never look idle.
func WithProcessJournal(ctx context.Context, write func(int) error) context.Context {
	return context.WithValue(ctx, processJournalKey{}, write)
}

func run(ctx context.Context, dir, home string, argv []string, input []byte, git bool, extra ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C", "HOME=" + home, "TMPDIR=" + home, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "GIT_ALLOW_PROTOCOL=file", "GIT_NO_REPLACE_OBJECTS=1", "GIT_CEILING_DIRECTORIES=" + filepath.Dir(dir)}
	cmd.Env = append(cmd.Env, extra...)
	cmd.Stdin = bytes.NewReader(input)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// Give the relay a chance to stop its separately supervised CLI group.
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) }
	cmd.WaitDelay = time.Second
	var out limited
	if git {
		cmd.Stdout = &out
	} else {
		cmd.Stdout = io.Discard
	}
	cmd.Stderr = io.Discard
	write, _ := ctx.Value(processJournalKey{}).(func(int) error)
	if write != nil {
		if err := write(0); err != nil {
			return nil, err
		}
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	if write != nil {
		if err := write(cmd.Process.Pid); err != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			_ = cmd.Wait()
			return nil, err
		}
	}
	err := cmd.Wait()
	// Reap stragglers from a trusted tool that returned before its children.
	if syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) == nil && err == nil {
		err = errors.New("process group outlived leader")
	}
	return out.buffer.Bytes(), err
}
func (p Profile) invoke(ctx context.Context, dir, home string, argv []string, stdin []byte) error {
	if e := os.Mkdir(home, 0700); e != nil {
		return e
	}
	if p.Isolation != "trusted" && p.Isolation != "system" {
		return errors.New("invalid isolation")
	}
	if p.Isolation == "system" {
		var e error
		argv, e = isolated(dir, home, argv)
		if e != nil {
			return e
		}
	}
	var extra []string
	if stdin != nil {
		for _, k := range p.EnvAllow {
			extra = append(extra, k+"="+os.Getenv(k))
		}
	}
	_, e := run(ctx, dir, home, argv, stdin, false, extra...)
	return e
}
