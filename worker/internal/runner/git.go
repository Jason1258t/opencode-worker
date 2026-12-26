package runner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
)

type Result struct {
	Reason string
	SHA256 string
	Tree   string
	Size   int64
	Seal   string
}

type checkout struct{ root, dir string }

func (c checkout) git(ctx context.Context, in []byte, args ...string) ([]byte, error) {
	argv := []string{"/usr/bin/git", "--git-dir=" + filepath.Join(c.root, "objects.git"), "--work-tree=" + c.dir, "-c", "core.bare=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "core.fsmonitor=false"}
	return run(ctx, c.dir, c.root, append(argv, args...), in, true, "GIT_INDEX_FILE="+c.dir+".index")
}
func (c checkout) prepare(ctx context.Context, commit string) error {
	if e := os.Mkdir(c.dir, 0700); e != nil {
		return e
	}
	raw, e := c.git(ctx, nil, "cat-file", "-t", commit)
	if e != nil || string(raw) != "commit\n" {
		return errors.New("invalid commit")
	}
	if _, e = c.git(ctx, nil, "read-tree", commit); e != nil {
		return e
	}
	entries, e := c.git(ctx, nil, "ls-files", "--stage", "-z")
	if e != nil {
		return e
	}
	for _, line := range bytes.Split(entries, []byte{0}) {
		if len(line) > 0 && !bytes.HasPrefix(line, []byte("100644 ")) && !bytes.HasPrefix(line, []byte("100755 ")) {
			return errors.New("unsupported link or gitlink")
		}
	}
	_, e = c.git(ctx, nil, "checkout-index", "-a", "-u")
	return e
}
func (c checkout) tree(ctx context.Context) (string, error) {
	e := filepath.WalkDir(c.dir, func(path string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		if strings.EqualFold(d.Name(), ".git") || (!d.IsDir() && !d.Type().IsRegular()) {
			return errors.New("unsupported workspace entry")
		}
		return nil
	})
	if e != nil {
		return "", e
	}
	if _, e = c.git(ctx, nil, "add", "-A", "-f", "--", "."); e != nil {
		return "", e
	}
	out, e := c.git(ctx, nil, "write-tree")
	return strings.TrimSpace(string(out)), e
}

var secretPattern = regexp.MustCompile(`(?i)(-----BEGIN [^-]*PRIVATE KEY|\b(authorization|api[_-]?key|password|access[_-]?token|secret)\s*[:=]|\b(sk-|ghp_)[A-Za-z0-9_-]{12,})`)

// Execute freezes the proposed diff before testing it on an independent index
// and working directory. No command runs with the original project as its cwd.
func (p Profile) Execute(ctx context.Context, root string, task []byte) Result {
	return p.execute(ctx, root, task, nil)
}

// ExecuteChain clones a local bare repository and checks that its authorized
// tip is still the pinned commit after checkout, before invoking the harness.
func (p Profile) ExecuteChain(ctx context.Context, root string, task []byte, confirm func(context.Context) bool) Result {
	if confirm == nil || !filepath.IsAbs(p.Repository) {
		return Result{Reason: "base_changed"}
	}
	out, err := run(ctx, root, root, []string{"/usr/bin/git", "--git-dir=" + p.Repository, "rev-parse", "--is-bare-repository"}, nil, true)
	if err != nil || string(out) != "true\n" {
		return Result{Reason: "base_changed"}
	}
	return p.execute(ctx, root, task, confirm)
}

func (p Profile) execute(ctx context.Context, root string, task []byte, confirm func(context.Context) bool) (r Result) {
	defer func() {
		if ctx.Err() != nil {
			r.Reason = "timeout_or_stop"
			r.Seal = ""
		}
	}()
	r.Reason = "checkout_failed"
	observed(ctx, Checkout)
	root, e := filepath.EvalSymlinks(root)
	if e != nil {
		return
	}
	clone := []string{"/usr/bin/git", "-c", "core.hooksPath=/dev/null", "clone", "--bare", "--local", "--no-hardlinks", "--template=", "--", p.Repository, "objects.git"}
	if _, e = run(ctx, root, root, clone, nil, true); e != nil {
		return
	}
	if _, e = os.Lstat(filepath.Join(root, "objects.git/objects/info/alternates")); !os.IsNotExist(e) {
		return
	}
	work := checkout{root, filepath.Join(root, "work")}
	if work.prepare(ctx, p.Commit) != nil {
		return
	}
	if confirm != nil && !confirm(ctx) {
		r.Reason = "base_changed"
		return
	}
	r.Reason = "contractor_failed"
	observed(ctx, Harness)
	if p.invoke(ctx, work.dir, filepath.Join(root, "home"), p.Argv, task) != nil {
		return
	}
	r.Reason = "unsafe_changes"
	observed(ctx, Package)
	tree, e := work.tree(ctx)
	if e != nil {
		return
	}
	files, e := work.git(ctx, nil, "diff", "--cached", "--no-renames", "--name-only", "-z", p.Commit, "--")
	if e != nil || len(files) == 0 {
		return
	}
	for _, name := range strings.Split(strings.TrimSuffix(string(files), "\x00"), "\x00") {
		if !slices.Contains(p.Paths, name) {
			return
		}
	}
	patch, e := work.git(ctx, nil, "diff", "--cached", "--no-renames", "--no-textconv", "--no-ext-diff", "--full-index", p.Commit, "--")
	if e != nil || len(patch) == 0 || bytes.Contains(patch, []byte("Binary files ")) || secretPattern.Match(patch) {
		return
	}
	for _, key := range p.EnvAllow {
		if bytes.Contains(patch, []byte(os.Getenv(key))) {
			return
		}
	}
	r.Reason = "package_failed"
	if e = os.WriteFile(filepath.Join(root, "result.patch"), patch, 0600); e != nil {
		return
	}
	r.Size = int64(len(patch))
	r.SHA256 = fmt.Sprintf("%x", sha256.Sum256(patch))
	r.Tree = tree
	verify := checkout{root, filepath.Join(root, "verify")}
	r.Reason = "apply_failed"
	if verify.prepare(ctx, p.Commit) != nil {
		return
	}
	if _, e = verify.git(ctx, patch, "apply", "--index", "--whitespace=nowarn", "-"); e != nil {
		return
	}
	if actual, e := verify.tree(ctx); e != nil || actual != tree {
		return
	}
	r.Reason = "verification_failed"
	observed(ctx, Verify)
	if p.invoke(ctx, verify.dir, filepath.Join(root, "verify-home"), p.VerifyArgv, nil) != nil {
		return
	}
	if actual, e := verify.tree(ctx); e != nil || actual != tree {
		return
	}
	r.Reason = "passed"
	// Keep any extra state produced by the harness. Even trusted tools can
	// leave a unique session or a pending delivery outside the checkout.
	for _, name := range []string{"home", "verify-home"} {
		entries, e := os.ReadDir(filepath.Join(root, name))
		if e != nil || len(entries) != 0 {
			return
		}
	}
	entries, e := os.ReadDir(root)
	if e != nil || len(entries) != 8 {
		return
	}
	if final, e := work.tree(ctx); e == nil && final == tree {
		r.Seal, _ = Fingerprint(root)
	}
	return
}

// Refuse recursive cleanup if any file changed, a link appeared, ownership
// differs, or the successful package has not been independently confirmed.
func Fingerprint(root string) (string, error) {
	h := sha256.New()
	// Large repositories stay on disk instead of monopolizing the daemon
	// during the final, synchronous ownership check.
	remaining := int64(128 << 20)
	e := filepath.WalkDir(root, func(path string, d fs.DirEntry, e error) error {
		if e != nil {
			return e
		}
		info, e := d.Info()
		if e != nil {
			return e
		}
		if info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || !d.IsDir() && !info.Mode().IsRegular() {
			return errors.New("unexpected owner or entry")
		}
		fmt.Fprintf(h, "%q %d %d\n", path, info.Mode(), info.Size())
		if !d.IsDir() {
			remaining -= info.Size()
			if remaining < 0 {
				return errors.New("cleanup inspection limit reached")
			}
			f, e := os.Open(path)
			if e != nil {
				return e
			}
			defer f.Close()
			_, e = io.Copy(h, f)
			return e
		}
		return nil
	})
	if e != nil {
		return "", e
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}
func Cleanup(root, owner, seal string) bool {
	if seal == "" || !strings.HasPrefix(filepath.Base(root), "work-"+owner+"-") {
		return false
	}
	canonical, e := filepath.EvalSymlinks(root)
	if e != nil {
		return false
	}
	found, e := Fingerprint(canonical)
	if e != nil || found != seal {
		return false
	}
	return os.RemoveAll(root) == nil
}
