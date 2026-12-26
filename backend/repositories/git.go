package repositories

import (
	"bytes"
	"context"
	"errors"
	"net/url"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/gitremote"
)

var sourcePath = regexp.MustCompile("^/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+$")
var branchName = regexp.MustCompile("^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$")
var unsafeFile = regexp.MustCompile(`(?i)(^|/)(\.git(/|$)|\.env($|\.)|id_(rsa|ed25519)|credentials|[^/]*\.(key|pem|p12)$)`)

func (in input) valid() bool {
	if !id.MatchString(in.ProjectID) || !branchName.MatchString(in.Branch) || strings.Contains(in.Branch, "..") || len(in.Paths) < 1 || len(in.Paths) > 64 || in.Timeout < 30 || in.Timeout > 900 {
		return false
	}
	return validFiles(in.Paths, in.Check)
}
func validFiles(paths []string, check string) bool {
	if len(paths) == 0 || len(paths) > 64 {
		return false
	}
	seen := map[string]bool{}
	for _, p := range paths {
		if seen[p] || p == "." || len(p) > 300 || !filepath.IsLocal(p) || filepath.Clean(p) != p || unsafeFile.MatchString(p) || strings.ContainsAny(p, "\x00\r\n\\") {
			return false
		}
		seen[p] = true
		switch check {
		case "python-unittest":
			if !strings.HasPrefix(filepath.Base(p), "test_") || !strings.HasSuffix(p, ".py") {
				return false
			}
		case "python-syntax":
			if !strings.HasSuffix(p, ".py") {
				return false
			}
		case "json":
			if !strings.HasSuffix(p, ".json") {
				return false
			}
		}
	}
	return true
}

func (p policy) source(value string) (string, string, error) {
	if alias, ok := strings.CutPrefix(value, "local:"); ok {
		path := p.Aliases[alias]
		if id.MatchString(alias) && filepath.IsAbs(path) && filepath.Clean(path) == path {
			if real, e := filepath.EvalSymlinks(path); e == nil && real == path {
				return path, "file", nil
			}
		}
		return "", "", ts.ErrInvalidRequest
	}
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "https" || !slices.Contains(p.Hosts, u.Host) || !sourcePath.MatchString(u.Path) || strings.Contains(u.Path, "..") || value != "https://"+u.Host+u.Path || len(value) > 512 {
		return "", "", ts.ErrInvalidRequest
	}
	return value, "https", nil
}

type limitedBuffer struct{ data bytes.Buffer }

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.data.Len()+len(p) > 4<<20 {
		return 0, errors.New("output limit")
	}
	return b.data.Write(p)
}

func snapshot(ctx context.Context, dir, source, protocol, branch string, access *gitremote.Access) (string, error) {
	// No ambient credentials, proxy, filters, hooks, submodules or redirects.
	git := func(args ...string) (string, error) {
		args = append([]string{"-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.fsmonitor=false", "-c", "transfer.fsckObjects=true"}, args...)
		cmd := exec.CommandContext(ctx, "/usr/bin/git", args...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "GIT_ALLOW_PROTOCOL=" + protocol, "LANG=C"}
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
		cmd.WaitDelay = time.Second
		var out limitedBuffer
		cmd.Stdout = &out
		if err := cmd.Run(); err != nil {
			return "", ts.ErrUnavailable
		}
		return strings.TrimSuffix(out.data.String(), "\n"), nil
	}
	if _, e := git("check-ref-format", "refs/heads/"+branch); e != nil {
		return "", ts.ErrInvalidRequest
	}
	// Fetch an exact branch ref rather than accepting a tag with the same name.
	if _, e := git("init", "--template=", "--quiet", "repo"); e != nil {
		return "", e
	}
	if access != nil {
		if e := access.Fetch(ctx, filepath.Join(dir, "repo"), branch); e != nil {
			return "", ts.ErrUnavailable
		}
	} else if _, e := git("-C", "repo", "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", source, "refs/heads/"+branch+":refs/heads/source"); e != nil {
		return "", e
	}
	sha, e := git("-C", "repo", "rev-parse", "--verify", "refs/heads/source^{commit}")
	if e != nil || !commitID.MatchString(sha) {
		return "", ts.ErrState
	}
	tree, e := git("-C", "repo", "ls-tree", "-rlz", sha)
	if e != nil {
		return "", e
	}
	total := int64(0)
	for _, line := range strings.Split(tree, "\x00") {
		if line == "" {
			continue
		}
		header, _, ok := strings.Cut(line, "\t")
		fields := strings.Fields(header)
		if !ok || len(fields) != 4 || (fields[0] != "100644" && fields[0] != "100755") {
			return "", ts.ErrInvalidRequest
		}
		size, e := strconv.ParseInt(fields[3], 10, 64)
		if e != nil || size < 0 || size > 128<<20-total {
			return "", ts.ErrInvalidRequest
		}
		total += size
	}
	if _, e = git("-C", "repo", "checkout", "--detach", "--quiet", sha); e != nil {
		return "", e
	}
	if _, e = git("init", "--bare", "--template=", "--quiet", "work.git"); e != nil {
		return "", e
	}
	// Fetch solely from this staged .git. Never write back to the source.
	protocol = "file"
	if _, e = git("-C", "work.git", "fetch", "--no-tags", "--depth=1", "../repo", "refs/heads/source:refs/heads/work"); e != nil {
		return "", e
	}
	if _, e = git("-C", "work.git", "symbolic-ref", "HEAD", "refs/heads/work"); e != nil {
		return "", e
	}
	got, e := git("-C", "work.git", "rev-parse", "refs/heads/work")
	if e != nil || got != sha {
		return "", ts.ErrState
	}
	return sha, nil
}
