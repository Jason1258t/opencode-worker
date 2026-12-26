// Package gitremote implements operator-scoped GitHub access for the
// repository registrar and the delivery service. No credential enters a job.
package gitremote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"forge.local/worker/projectprofile"
	"forge.local/worker/strictjson"
)

var (
	ErrPRRejected = errors.New("github: pull request validation rejected (HTTP 422)")
	ErrConflict   = errors.New("github: conflicting destination")
	unavailable   = errors.New("github: unavailable or unauthorized")
	ownerRepo     = regexp.MustCompile(`^https://github\.com/([a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99})\.git$`)
	name          = regexp.MustCompile("^[a-z][a-z0-9_-]{0,40}$")
	ref           = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$`)
	sha           = regexp.MustCompile("^[0-9a-f]{40}$")
)

type notSentError struct{ error }

func (e *notSentError) Unwrap() error { return e.error }

// NotSent reports that this Run's apply failed before Git push or the PR
// creation POST. It says nothing about token issuance or earlier attempts.
// An aggregate with other failures cannot prove the write was never sent.
func NotSent(err error) bool {
	for ; err != nil; err = errors.Unwrap(err) {
		if _, ok := err.(*notSentError); ok {
			return true
		}
	}
	return false
}

func beforeWrite(apply bool, err error) error {
	if !apply || err == nil || errors.Is(err, ErrConflict) || errors.Is(err, ErrPRRejected) {
		return err
	}
	return &notSentError{err}
}

type Alias struct {
	ID         string `json:"id"`
	Repository string `json:"repository"`
	CanPublish bool   `json:"canPublish"`
}
type Access struct {
	App *App `json:"app,omitempty"`
	Alias
	TokenFile  string `json:"tokenFile,omitempty"`
	SSHKey     string `json:"sshKey,omitempty"`
	KnownHosts string `json:"knownHosts,omitempty"`
	APISocket  string `json:"apiSocket,omitempty"`
}
type Binding struct {
	Project    string `json:"project"`
	AccessID   string `json:"accessId"`
	Repository string `json:"repository"`
	Base       string `json:"base"`
	Head       string `json:"head"`
	Initial    string `json:"initial"`
}

func privateFile(path string) bool {
	s, e := os.Lstat(path)
	if e != nil || !s.Mode().IsRegular() || !filepath.IsAbs(path) || s.Mode().Perm()&0077 != 0 || s.Size() == 0 || s.Size() > 16384 {
		return false
	}
	stat, ok := s.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid() && stat.Nlink == 1
}
func List() ([]Access, error) {
	var p struct {
		Accesses []Access `json:"accesses"`
	}
	path := os.Getenv("FS_GITHUB_POLICY")
	if path == "" {
		return nil, nil
	}
	if !filepath.IsAbs(path) || strictjson.Read(path, &p) != nil {
		return nil, unavailable
	}
	seen := map[string]bool{}
	for _, a := range p.Accesses {
		if !name.MatchString(a.ID) || seen[a.ID] || !ownerRepo.MatchString(a.Repository) || strings.Contains(a.Repository, "..") {
			return nil, unavailable
		}
		seen[a.ID] = true
		if a.App != nil {
			if a.TokenFile != "" || a.SSHKey != "" || a.KnownHosts != "" || a.APISocket != "" || a.App.Validate() != nil {
				return nil, unavailable
			}
			continue
		}
		if a.SSHKey != "" {
			if !privateFile(a.SSHKey) || !privateFile(a.KnownHosts) {
				return nil, unavailable
			}
		} else if a.TokenFile == "" || a.KnownHosts != "" {
			return nil, unavailable
		}
		if a.TokenFile != "" && !privateFile(a.TokenFile) {
			return nil, unavailable
		}
		if a.APISocket != "" && (!filepath.IsAbs(a.APISocket) || a.TokenFile != "") {
			return nil, unavailable
		}
		if a.CanPublish && a.TokenFile == "" && a.APISocket == "" {
			return nil, unavailable
		}
	}
	return p.Accesses, nil
}
func Lookup(id, repository string) (Access, error) {
	all, e := List()
	if e != nil {
		return Access{}, e
	}
	for _, a := range all {
		if a.ID == id && a.Repository == repository {
			return a, nil
		}
	}
	return Access{}, unavailable
}

// A policy read only authorizes the operation at that instant. Never
// silently adopt a replacement credential or installation halfway through.
func (a Access) authorized(write bool) bool {
	if write && !a.CanPublish {
		return false
	}
	current, err := Lookup(a.ID, a.Repository)
	return err == nil && reflect.DeepEqual(a, current)
}

func validRef(v string) bool {
	if !ref.MatchString(v) || v == "HEAD" || strings.HasPrefix(v, "refs/") || strings.Contains(v, "..") || strings.HasSuffix(v, ".") {
		return false
	}
	for _, part := range strings.Split(v, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".lock") {
			return false
		}
	}
	return true
}
func ValidTarget(base, head string) bool {
	return validRef(base) && validRef(head) && strings.HasPrefix(head, "forge/") && head != base
}

func (a Access) slug() string {
	return strings.TrimSuffix(strings.TrimPrefix(a.Repository, "https://github.com/"), ".git")
}

// Only the trusted Git process receives credentials. Disable storage,
// inherited helpers, SSH agent forwarding, redirects and ambient Git settings.
func (a Access) git(ctx context.Context, dir string, params ...string) (string, error) {
	args := params
	for len(args) >= 2 && args[0] == "-c" {
		args = args[2:]
	}
	if len(args) == 0 {
		return "", ErrConflict
	}
	var scope string
	switch args[0] {
	case "ls-remote", "fetch":
		scope = "read"
	case "push":
		scope = "push"
	case "rev-parse": // Local ancestry check only.
	default:
		return "", ErrConflict
	}
	if scope != "" && !a.authorized(scope == "push") {
		return "", beforeWrite(scope == "push", unavailable)
	}
	remote := a.Repository
	env := []string{"PATH=/usr/bin:/bin", "HOME=/nonexistent", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "LANG=C"}
	argv := []string{"-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", "-c", "credential.helper=", "-c", "core.fsmonitor=false", "-c", "transfer.fsckObjects=true", "-c", "push.followTags=false"}
	if a.SSHKey != "" {
		remote = "git@github.com:" + a.slug() + ".git"
		env = append(env, "GIT_ALLOW_PROTOCOL=ssh", "FS_GIT_IDENTITY="+a.SSHKey, "FS_GIT_HOSTS="+a.KnownHosts, "GIT_SSH_VARIANT=ssh", `GIT_SSH_COMMAND=/usr/bin/ssh -F /dev/null -i "$FS_GIT_IDENTITY" -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile="$FS_GIT_HOSTS" -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o ConnectTimeout=6`)
	} else if a.App != nil {
		env = append(env, "GIT_ALLOW_PROTOCOL=https")
		if scope != "" {
			token, err := a.App.Token(ctx, a.slug(), scope)
			if err != nil {
				return "", beforeWrite(scope == "push", err)
			}
			// The helper runs in Git's minimal environment. Do not write the token to
			// disk, the remote URL, a command argument or the contractor environment.
			env = append(env, "FS_GIT_APP_TOKEN="+token)
			argv = append(argv, "-c", `credential.helper=!f() { if test "$1" = get; then printf 'username=x-access-token\npassword=%s\n' "$FS_GIT_APP_TOKEN"; fi; }; f`)
		}
	} else {
		env = append(env, "GIT_ALLOW_PROTOCOL=https", "FS_GIT_TOKEN_FILE="+a.TokenFile)
		argv = append(argv, "-c", `credential.helper=!f() { if test "$1" = get; then printf 'username=x-access-token\npassword=%s\n' "$(cat "$FS_GIT_TOKEN_FILE")"; fi; }; f`)
	}
	for i, arg := range params {
		if arg == "@remote" {
			params[i] = remote
		}
	}
	if scope != "" && !a.authorized(scope == "push") {
		return "", beforeWrite(scope == "push", unavailable)
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/git", append(argv, params...)...)
	cmd.Env = env
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	out, e := cmd.Output()
	if e != nil {
		// Once Git started, neither a failed exit nor cancellation rules out a push.
		return "", beforeWrite(scope == "push" && cmd.Process == nil, unavailable)
	}
	return strings.TrimSpace(string(out)), nil
}
func (a Access) Fetch(ctx context.Context, repo, branch string) error {
	if !validRef(branch) {
		return ErrConflict
	}
	_, e := a.git(ctx, repo, "fetch", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", "@remote", "refs/heads/"+branch+":refs/heads/source")
	return e
}

// A publication uses a single trusted repository and the same bounded context
// for Git and the pull request API. Initial pins the target of the PR, whereas
// the parent of a later work commit is the previous delivery on Head.
type publication struct {
	access  Access
	binding Binding
	git     func(...string) (string, error)
	client  *http.Client
}

func (p publication) refs() (base, head string, err error) {
	source, target := "refs/heads/"+p.binding.Base, "refs/heads/"+p.binding.Head
	out, err := p.git("ls-remote", "--heads", "@remote", source, target)
	if err != nil {
		return "", "", err
	}
	if out == "" {
		return "", "", ErrConflict
	}
	for line := range strings.SplitSeq(out, "\n") {
		oid, name, ok := strings.Cut(line, "\t")
		if !ok || !sha.MatchString(oid) {
			return "", "", ErrConflict
		}
		switch {
		case name == source && base == "":
			base = oid
		case name == target && head == "":
			head = oid
		default:
			return "", "", ErrConflict
		}
	}
	return base, head, nil
}

func (p publication) branch(ctx context.Context, base, commit string, apply bool) (string, error) {
	b := p.binding
	target := "refs/heads/" + b.Head
	source, head, e := p.refs()
	if e != nil {
		return "", beforeWrite(apply, e)
	}
	// An observed push remains a fact even if the PR base subsequently moves.
	// The PR step independently requires the original base.
	if head == commit {
		return target + " " + commit, nil
	}
	if source != b.Initial || base == b.Initial && head != "" || base != b.Initial && head != base {
		return "", ErrConflict
	}
	if parent, e := p.git("rev-parse", "--verify", commit+"^"); e != nil || parent != base {
		return "", ErrConflict
	}
	// Pin the advertised old value in a pre-push check. The ordinary Git push
	// itself is fast-forward only and the server atomically checks the old ref.
	prior, e := p.findPR(ctx, base)
	if e != nil {
		return "", beforeWrite(apply, e)
	}
	if (base == b.Initial) != (prior == "") {
		return "", ErrConflict
	}
	if !apply {
		return "", nil
	}
	expected := base
	if base == b.Initial {
		expected = strings.Repeat("0", 40)
	}
	hooks, e := os.MkdirTemp("", "forge-push-*")
	if e != nil {
		return "", beforeWrite(apply, unavailable)
	}
	defer os.RemoveAll(hooks)
	script := fmt.Sprintf(`#!/bin/sh
read -r src new dst old || exit 1
[ "$new" = "%s" ] && [ "$dst" = "%s" ] && [ "$old" = "%s" ] || exit 1
if read -r extra; then exit 1; fi
exit 0
`, commit, target, expected)
	if os.WriteFile(filepath.Join(hooks, "pre-push"), []byte(script), 0700) != nil {
		return "", beforeWrite(apply, unavailable)
	}
	// The API read above may have taken time. Recheck both refs immediately
	// before pushing. Git's pre-push check additionally pins the old head.
	source, current, e := p.refs()
	if e != nil {
		return "", beforeWrite(apply, e)
	}
	if source != b.Initial || current != head {
		return "", ErrConflict
	}
	_, e = p.git("-c", "core.hooksPath="+hooks, "push", "--porcelain", "--recurse-submodules=no", "@remote", commit+":"+target)
	return "", e
}

type point struct {
	Ref  string `json:"ref"`
	SHA  string `json:"sha"`
	Repo struct {
		FullName string `json:"full_name"`
	} `json:"repo"`
}
type pull struct {
	Number     int    `json:"number"`
	State      string `json:"state"`
	Head, Base point
}

func (a Access) client() *http.Client {
	t := &http.Transport{TLSHandshakeTimeout: 6 * time.Second, ResponseHeaderTimeout: 10 * time.Second, DisableKeepAlives: true}
	if a.APISocket != "" {
		t.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", a.APISocket)
		}
	}
	return &http.Client{Transport: t, Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}
func (a Access) api(ctx context.Context, c *http.Client, query string, body []byte, result any) error {
	if !a.authorized(body != nil) || ctx.Err() != nil {
		return beforeWrite(body != nil, unavailable)
	}
	origin := "https://api.github.com"
	if a.APISocket != "" {
		origin = "http://localhost"
	}
	method := "GET"
	if body != nil {
		method = "POST"
	}
	r, e := http.NewRequestWithContext(ctx, method, origin+"/repos/"+a.slug()+"/pulls"+query, bytes.NewReader(body))
	if e != nil {
		return beforeWrite(body != nil, unavailable)
	}
	if a.App != nil {
		scope := "pr-read"
		if method == "POST" {
			scope = "pr-write"
		}
		token, err := a.App.Token(ctx, a.slug(), scope)
		if err != nil {
			return beforeWrite(body != nil, err)
		}
		r.Header.Set("Authorization", "Bearer "+token)
	} else if a.APISocket == "" {
		key, err := os.ReadFile(a.TokenFile)
		if err != nil {
			return beforeWrite(body != nil, unavailable)
		}
		r.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(key)))
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/vnd.github+json")
	if !a.authorized(body != nil) || ctx.Err() != nil {
		return beforeWrite(body != nil, unavailable)
	}
	res, e := c.Do(r)
	if e != nil {
		return unavailable
	}
	defer res.Body.Close()
	if method == "POST" && res.StatusCode == http.StatusUnprocessableEntity {
		return ErrPRRejected
	}
	if method == "POST" && res.StatusCode != 201 || method == "GET" && res.StatusCode != 200 {
		return unavailable
	}
	raw, e := io.ReadAll(io.LimitReader(res.Body, 2<<20))
	if e != nil || json.Unmarshal(raw, result) != nil {
		return unavailable
	}
	return nil
}

func (p publication) checkPRRefs(commit string) error {
	source, head, err := p.refs()
	if err != nil {
		return err
	}
	if source != p.binding.Initial || head != commit {
		return ErrConflict
	}
	return nil
}

func (p publication) pullRequest(ctx context.Context, base, commit string, apply bool) (string, error) {
	// Only the first delivery may create a PR. A retargeted or missing
	// PR on an existing chain requires an operator decision.
	evidence, err := p.findPR(ctx, commit)
	if err != nil {
		return "", beforeWrite(apply, err)
	}
	if evidence == "" && base != p.binding.Initial {
		return "", ErrConflict
	}
	if apply && evidence != "" {
		return evidence, nil
	}
	// The API may still show the previous base after a branch change.
	// Confirm live Git refs before reserving a write, creating a PR and on readback.
	if err = p.checkPRRefs(commit); err != nil {
		return "", beforeWrite(apply, err)
	}
	if !apply {
		return evidence, nil
	}
	b := p.binding
	data, _ := json.Marshal(map[string]string{"title": "Forge Spirits · " + b.Project, "head": b.Head, "base": b.Base, "body": "Automated delivery for " + b.Project + ". Subsequent verified commits continue on this branch."})
	var pr pull
	if err := p.access.api(ctx, p.client, "", data, &pr); err != nil {
		return "", err
	}
	return p.prEvidence(pr, commit)
}

func (p publication) findPR(ctx context.Context, commit string) (string, error) {
	a, b, c := p.access, p.binding, p.client
	owner, _, _ := strings.Cut(a.slug(), "/")
	q := url.Values{"head": {owner + ":" + b.Head}, "base": {b.Base}, "state": {"all"}, "per_page": {"2"}}
	var prs []pull
	if e := a.api(ctx, c, "?"+q.Encode(), nil, &prs); e != nil {
		return "", e
	}
	if prs == nil || len(prs) > 1 {
		return "", ErrConflict
	}
	if len(prs) == 0 {
		return "", nil
	}
	return p.prEvidence(prs[0], commit)
}

func (p publication) prEvidence(pr pull, commit string) (string, error) {
	a, b := p.access, p.binding
	if pr.Number <= 0 || pr.State != "open" || pr.Head.Ref != b.Head || pr.Head.Repo.FullName != a.slug() || pr.Base.Ref != b.Base || pr.Base.SHA != b.Initial || pr.Base.Repo.FullName != a.slug() {
		return "", ErrConflict
	}
	if pr.Head.SHA != commit {
		return "", unavailable
	}
	return "https://github.com/" + a.slug() + "/pull/" + strconv.Itoa(pr.Number) + " " + commit, nil
}

// The registrar records a second copy of the immutable destination when
// creating the project. Changing only the delivery binding must not redirect
// an already approved package.
func (b Binding) registered(snapshot projectprofile.Snapshot) bool {
	var record struct {
		Profile     map[string]json.RawMessage
		Key, Intent string
	}
	if snapshot.Decode("receipt.json", &record) != nil {
		return false
	}
	for k, expected := range map[string]string{"projectId": b.Project, "accessId": b.AccessID, "repository": b.Repository, "branch": b.Base, "remoteBranch": b.Head, "commit": b.Initial} {
		var actual string
		if expected == "" || json.Unmarshal(record.Profile[k], &actual) != nil || actual != expected {
			return false
		}
	}
	return true
}

// Run executes one phase of the caller's durable receipt protocol.
func Run(ctx context.Context, action, project, repo, head, base, commit string, apply bool) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 22*time.Second)
	defer cancel()
	if action != "branch" && action != "pull_request" {
		return "", fmt.Errorf("%w: invalid action", ErrConflict)
	}
	var b Binding
	if !filepath.IsAbs(repo) || filepath.Base(repo) != "work.git" || filepath.Base(filepath.Dir(repo)) != project || !name.MatchString(project) || !sha.MatchString(base) || !sha.MatchString(commit) {
		return "", ErrConflict
	}
	snapshot, err := projectprofile.Open(filepath.Dir(repo))
	if err != nil || snapshot.Decode("github.json", &b) != nil || b.Project != project || b.Head != head || !ValidTarget(b.Base, head) || !sha.MatchString(b.Initial) || !b.registered(snapshot) || !snapshot.Current() {
		return "", ErrConflict
	}
	a, e := Lookup(b.AccessID, b.Repository)
	if e != nil || !a.CanPublish {
		return "", beforeWrite(apply, unavailable)
	}
	p := publication{
		access: a, binding: b, client: a.client(),
		git: func(args ...string) (string, error) { return a.git(ctx, repo, args...) },
	}
	if action == "branch" {
		return p.branch(ctx, base, commit, apply)
	}
	return p.pullRequest(ctx, base, commit, apply)
}
