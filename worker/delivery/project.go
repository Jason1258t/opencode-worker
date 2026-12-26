package delivery

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// PatchPolicy is trusted input independent of the contractor's patch.
type PatchPolicy struct {
	BaseCommit string            `json:"baseCommit"`
	Files      map[string]string `json:"files"`
}

type PatchProof struct {
	BaseCommit string `json:"baseCommit"`
	Tree       string `json:"tree"`
	Commit     string `json:"commit"`
}

var fullOID = regexp.MustCompile(`^(?:[0-9a-f]{40}|[0-9a-f]{64})$`)

func (p PatchPolicy) valid() bool {
	if !fullOID.MatchString(p.BaseCommit) || len(p.Files) == 0 || len(p.Files) > 64 {
		return false
	}
	for name, expected := range p.Files {
		if !fs.ValidPath(name) || name == "." || strings.Contains(name, attemptToken) || strings.ContainsAny(name, "\x00\\") || (!digest.MatchString(expected) && expected != "deleted") {
			return false
		}
		for _, segment := range strings.Split(name, "/") {
			if strings.EqualFold(segment, ".git") {
				return false
			}
		}
	}
	return true
}

type ProjectGit struct{}

func projectHead(ctx context.Context, r Request) (repository, string, string, error) {
	if r.Kind != "merge" || r.Patch == nil && r.verified == nil {
		return "", "", "", ErrUnsupported
	}
	if r.Patch != nil && (r.verified != nil || !r.Patch.valid()) {
		return "", "", "", ErrDenied
	}
	return branchHead(ctx, r.Step)
}

func branchHead(ctx context.Context, step Step) (repository, string, string, error) {
	repo, ref, err := openGit(ctx, Request{Step: step})
	if err != nil {
		return "", "", "", err
	}
	if _, err = repo.git(ctx, nil, "symbolic-ref", "-q", ref); err == nil {
		return "", "", "", ErrConflict
	}
	if !exitCode(err, 1) {
		return "", "", "", err
	}
	head, err := repo.git(ctx, nil, "show-ref", "--verify", "--hash", ref)
	if err != nil {
		if _, check := repo.git(ctx, nil, "show-ref", "--verify", "--quiet", ref); exitCode(check, 1) {
			return "", "", "", ErrConflict
		}
		return "", "", "", err
	}
	return repo, ref, strings.TrimSpace(head), nil
}

func patchCommit(tree, base, sha string) string {
	return strings.Replace(commit(tree, sha), "\nauthor ", "\nparent "+base+"\nauthor ", 1)
}

// The review index and new objects are private. Publication rebuilds the exact
// same tree using a fresh index, and compares its ID before changing any ref.
func preparePatch(ctx context.Context, r Request, data []byte, review bool) (PatchProof, error) {
	var zero PatchProof
	if sum(data) != r.SHA256 {
		return zero, ErrDigest
	}
	repo, _, head, err := projectHead(ctx, r)
	if err != nil {
		return zero, err
	}
	if head != r.baseCommit() {
		return zero, ErrConflict
	}
	if kind, err := repo.git(ctx, nil, "cat-file", "-t", head); err != nil || kind != "commit\n" {
		return zero, ErrConflict
	}
	dir, err := os.MkdirTemp("", "forge-patch-*")
	if err != nil {
		return zero, err
	}
	defer os.RemoveAll(dir)
	env := []string{"GIT_INDEX_FILE=" + filepath.Join(dir, "index")}
	if review {
		objects := filepath.Join(dir, "objects")
		if err = os.Mkdir(objects, 0700); err != nil {
			return zero, err
		}
		if strings.ContainsRune(r.Target, os.PathListSeparator) {
			return zero, ErrDenied
		}
		env = append(env, "GIT_OBJECT_DIRECTORY="+objects, "GIT_ALTERNATE_OBJECT_DIRECTORIES="+filepath.Join(r.Target, "objects"))
	}
	if _, err = repo.gitEnv(ctx, env, nil, "read-tree", head); err != nil {
		return zero, err
	}
	if _, err = repo.gitEnv(ctx, env, data, "apply", "--cached", "--whitespace=nowarn", "-"); err != nil {
		return zero, fmt.Errorf("%w: patch does not apply", ErrConflict)
	}
	tree, err := repo.gitEnv(ctx, env, nil, "write-tree")
	if err != nil {
		return zero, err
	}
	tree = strings.TrimSpace(tree)
	if err = r.checkTree(ctx, repo, env, tree); err != nil {
		return zero, err
	}
	body := patchCommit(tree, head, r.SHA256)
	oid, err := repo.gitEnv(ctx, env, []byte(body), "hash-object", "-t", "commit", "-w", "--stdin")
	if err != nil {
		return zero, err
	}
	return PatchProof{head, tree, strings.TrimSpace(oid)}, nil
}

func (r Request) baseCommit() string {
	if r.verified != nil {
		return r.verified.base
	}
	return r.Patch.BaseCommit
}

func (r Request) checkTree(ctx context.Context, repo repository, env []string, tree string) error {
	if r.verified == nil {
		return checkFiles(ctx, repo, env, r.Patch, tree)
	}
	if tree != r.verified.tree {
		return ErrConflict
	}
	return nil
}

// Raw NUL-separated paths avoid quoting, pathspec expansion and ambiguous
// names. Only plain files may change. New executable bits are forbidden.
func checkFiles(ctx context.Context, repo repository, env []string, p *PatchPolicy, tree string) error {
	diff, err := repo.gitEnv(ctx, env, nil, "diff-tree", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", "-r", "-z", p.BaseCommit, tree, "--")
	if err != nil {
		return err
	}
	parts := strings.Split(diff, "\x00")
	if len(parts) != 2*len(p.Files)+1 {
		return ErrConflict
	}
	for i := 0; i < len(parts)-1; i += 2 {
		fields := strings.Fields(parts[i])
		expected, ok := p.Files[parts[i+1]]
		if !ok || len(fields) != 5 {
			return ErrConflict
		}
		old, newMode := strings.TrimPrefix(fields[0], ":"), fields[1]
		if old != "100644" && old != "100755" && old != "000000" {
			return ErrConflict
		}
		if newMode == "000000" && expected == "deleted" {
			continue
		}
		if newMode != "100644" && !(newMode == "100755" && old == "100755") {
			return ErrConflict
		}
		if old != "000000" && old != newMode {
			return ErrConflict
		}
		content, err := repo.gitEnv(ctx, env, nil, "cat-file", "blob", fields[3])
		if err != nil {
			return err
		}
		if sum([]byte(content)) != expected {
			return fmt.Errorf("%w: unexpected file content", ErrConflict)
		}
	}
	return nil
}

func (ProjectGit) Apply(ctx context.Context, r Request, data []byte) error {
	if r.Proof == nil {
		return ErrDenied
	}
	proof, err := preparePatch(ctx, r, data, false)
	if err != nil {
		return err
	}
	if proof != *r.Proof {
		return ErrConflict
	}
	_, err = repository(r.Target).git(ctx, nil, "update-ref", "--no-deref", "refs/heads/"+r.Ref, proof.Commit, proof.BaseCommit)
	return err
}

func (ProjectGit) Inspect(ctx context.Context, r Request) (string, error) {
	repo, ref, head, err := projectHead(ctx, r)
	if err != nil {
		return "", err
	}
	proof := r.Proof
	if proof == nil || proof.BaseCommit != r.baseCommit() || !fullOID.MatchString(proof.Tree) || !fullOID.MatchString(proof.Commit) {
		return "", ErrDenied
	}
	if head == proof.BaseCommit {
		return "", nil
	}
	if head != proof.Commit {
		return "", ErrConflict
	}
	if r.verified != nil {
		if err := verifyObjects(ctx, repo, proof.BaseCommit, []chainLink{{*proof, r.SHA256}}); err != nil {
			return "", err
		}
	} else {
		body, err := repo.git(ctx, nil, "cat-file", "commit", head)
		if err != nil {
			return "", err
		}
		if body != patchCommit(proof.Tree, proof.BaseCommit, r.SHA256) {
			return "", ErrConflict
		}
	}
	if err = r.checkTree(ctx, repo, nil, proof.Tree); err != nil {
		return "", err
	}
	return proof.evidence(ref, r.SHA256), nil
}

func (p PatchProof) evidence(ref, sha string) string {
	return ref + " " + p.Commit + " tree " + p.Tree + " sha256 " + sha
}
