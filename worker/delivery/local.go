package delivery

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// LocalAdapters never use a network transport. Git targets are trusted, existing
// bare repositories. The deploy target is an existing private directory.
func LocalAdapters() map[string]Adapter {
	return map[string]Adapter{"merge": ProjectGit{}, "branch": LocalGit{}, "release": LocalGit{}, "deploy": Directory{}}
}

type Directory struct{}

func directory(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
		return ErrDenied
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return ErrDenied
	}
	return nil
}

func (Directory) Inspect(ctx context.Context, r Request) (string, error) {
	if r.Kind != "deploy" {
		return "", ErrDenied
	}
	if err := directory(r.Target); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	name := filepath.Join(r.Target, "package.bin")
	item, err := os.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !item.Mode().IsRegular() || item.Size() > MaxBytes {
		return "", ErrConflict
	}
	if _, err = snapshot(name, r.SHA256); errors.Is(err, ErrDigest) {
		return "", ErrConflict
	}
	if err != nil {
		return "", err
	}
	return "package.bin sha256 " + r.SHA256, nil
}

func (Directory) Apply(ctx context.Context, r Request, data []byte) error {
	if r.Kind != "deploy" || sum(data) != r.SHA256 {
		return ErrDenied
	}
	if err := directory(r.Target); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	tmp, err := staged(r.Target, data)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	if err = os.Link(tmp, filepath.Join(r.Target, "package.bin")); err != nil {
		return err
	}
	return syncDir(r.Target)
}

type LocalGit struct{}

type repository string

// Avoid inherited git-dir, alternates, replacement objects, global URL rewrites
// and hooks. Only plumbing commands against a local directory are used.
func (repo repository) git(ctx context.Context, in []byte, args ...string) (string, error) {
	return repo.gitEnv(ctx, nil, in, args...)
}

func (repo repository) gitEnv(ctx context.Context, env []string, in []byte, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"--git-dir=" + string(repo), "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"}, args...)...)
	cmd.Dir = string(repo)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_ALLOW_PROTOCOL=", "GIT_NO_REPLACE_OBJECTS=1", "GIT_NO_LAZY_FETCH=1", "GIT_TERMINAL_PROMPT=0"}
	cmd.Env = append(cmd.Env, env...)
	cmd.Stdin = bytes.NewReader(in)
	var out bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &out, left: MaxBytes}
	err := cmd.Run()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		return "", fmt.Errorf("git %s: %w", args[0], err)
	}
	return out.String(), nil
}

type limitedWriter struct {
	w    io.Writer
	left int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if len(p) > l.left {
		return 0, errors.New("git object too large")
	}
	l.left -= len(p)
	return l.w.Write(p)
}

func openGit(ctx context.Context, r Request) (repository, string, error) {
	if err := directory(r.Target); err != nil {
		return "", "", err
	}
	ref := "refs/heads/" + r.Ref
	switch r.Kind {
	case "release":
		ref = "refs/tags/" + r.Ref
	case "branch", "merge":
	default:
		return "", "", ErrDenied
	}
	if r.Ref == "" || len(r.Ref) > 200 || strings.HasPrefix(r.Ref, "-") {
		return "", "", ErrDenied
	}
	repo := repository(r.Target)
	bare, err := repo.git(ctx, nil, "rev-parse", "--is-bare-repository")
	if err != nil {
		return "", "", err
	}
	if bare != "true\n" {
		return "", "", ErrDenied
	}
	if _, err = repo.git(ctx, nil, "check-ref-format", ref); err != nil {
		return "", "", ErrDenied
	}
	return repo, ref, nil
}

// Deterministic root commit shared by a branch and its lightweight release tag.
// This is an artifact repository, not a mutable checkout of the source tree.
func commit(tree, sha string) string {
	const identity = "Forge Spirits <delivery@localhost> 946684800 +0000\n"
	return "tree " + tree + "\nauthor " + identity + "committer " + identity + "\nPackage SHA-256 " + sha + "\n"
}

func (LocalGit) Apply(ctx context.Context, r Request, data []byte) error {
	if r.Kind == "merge" || r.verified != nil {
		return ErrDenied
	}
	if sum(data) != r.SHA256 {
		return ErrDigest
	}
	repo, ref, err := openGit(ctx, r)
	if err != nil {
		return err
	}
	blob, err := repo.git(ctx, data, "hash-object", "-w", "--stdin")
	if err != nil {
		return err
	}
	entry := "100644 blob " + strings.TrimSpace(blob) + "\tpackage.bin\n"
	tree, err := repo.git(ctx, []byte(entry), "mktree")
	if err != nil {
		return err
	}
	body := commit(strings.TrimSpace(tree), r.SHA256)
	oid, err := repo.git(ctx, []byte(body), "hash-object", "-t", "commit", "-w", "--stdin")
	if err != nil {
		return err
	}
	// Empty old value requires that the exact ref did not exist.
	_, err = repo.git(ctx, nil, "update-ref", "--no-deref", ref, strings.TrimSpace(oid), "")
	return err
}

func exitCode(err error, n int) bool {
	var e *exec.ExitError
	return errors.As(err, &e) && e.ExitCode() == n
}

func (LocalGit) Inspect(ctx context.Context, r Request) (string, error) {
	if r.Kind == "merge" || r.verified != nil {
		return "", ErrDenied
	}
	repo, ref, err := openGit(ctx, r)
	if err != nil {
		return "", err
	}
	if _, err = repo.git(ctx, nil, "symbolic-ref", "-q", ref); err == nil {
		return "", ErrConflict
	}
	if !exitCode(err, 1) {
		return "", err
	}
	if _, err = repo.git(ctx, nil, "show-ref", "--verify", "--quiet", ref); exitCode(err, 1) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	oid, err := repo.git(ctx, nil, "rev-parse", "--verify", ref)
	if err != nil {
		return "", err
	}
	oid = strings.TrimSpace(oid)
	typ, err := repo.git(ctx, nil, "cat-file", "-t", oid)
	if err != nil {
		return "", err
	}
	if typ != "commit\n" {
		return "", ErrConflict
	}
	tree, err := repo.git(ctx, nil, "rev-parse", "--verify", oid+"^{tree}")
	if err != nil {
		return "", err
	}
	body, err := repo.git(ctx, nil, "cat-file", "commit", oid)
	if err != nil {
		return "", err
	}
	if body != commit(strings.TrimSpace(tree), r.SHA256) {
		return "", ErrConflict
	}
	entries, err := repo.git(ctx, nil, "ls-tree", oid)
	if err != nil {
		return "", err
	}
	blob, err := repo.git(ctx, nil, "rev-parse", "--verify", oid+":package.bin")
	if err != nil {
		return "", err
	}
	if entries != "100644 blob "+strings.TrimSpace(blob)+"\tpackage.bin\n" {
		return "", ErrConflict
	}
	actual, err := repo.git(ctx, nil, "cat-file", "blob", strings.TrimSpace(blob))
	if err != nil {
		return "", err
	}
	if sum([]byte(actual)) != r.SHA256 {
		return "", ErrConflict
	}
	return ref + " " + oid + " sha256 " + r.SHA256, nil
}
