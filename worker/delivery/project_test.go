package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func projectFixture(t *testing.T) (fixture, string, string) {
	t.Helper()
	dir := t.TempDir()
	git(t, dir, "init", "--template=", "-b", "main", ".")
	write := func(name, value string) { must(t, os.WriteFile(filepath.Join(dir, name), []byte(value), 0600)) }
	write("answer.txt", "original\n")
	write("untouched", "keep\n")
	git(t, dir, "add", ".")
	commit := func() {
		git(t, dir, "-c", "user.name=test", "-c", "user.email=test@invalid", "commit", "-am", "fixture")
	}
	commit()
	base := strings.TrimSpace(git(t, dir, "rev-parse", "HEAD"))
	write("answer.txt", "verified\n")
	patch := git(t, dir, "diff", "--full-index", "--no-renames", "--no-ext-diff")
	write("answer.txt", "foreign\n")
	commit()
	other := strings.TrimSpace(git(t, dir, "rev-parse", "HEAD"))
	repo := filepath.Join(t.TempDir(), "project.git")
	must(t, os.Rename(filepath.Join(dir, ".git"), repo))
	git(t, repo, "config", "core.bare", "true")
	must(t, os.Remove(filepath.Join(repo, "index")))
	git(t, repo, "update-ref", "refs/heads/main", base, other)
	f := setup(t, Step{"merge", repo, "main"})
	f.profile.Patch = &PatchPolicy{base, map[string]string{"answer.txt": sum([]byte("verified\n"))}}
	must(t, os.WriteFile(f.path, []byte(patch), 0600))
	f.order.SHA256 = sum([]byte(patch))
	f.review.SHA256 = f.order.SHA256
	return f, repo, other
}

func TestProjectPinnedPromotion(t *testing.T) {
	f, repo, _ := projectFixture(t)
	objects := git(t, repo, "count-objects", "-v")
	f.accept(t)
	if git(t, repo, "count-objects", "-v") != objects {
		t.Fatal("review changed object store")
	}
	r, err := f.Status("site", "a1")
	must(t, err)
	proof := r.Decision.Proof
	if proof == nil || proof.BaseCommit != f.profile.Patch.BaseCommit || git(t, repo, "show", "main:answer.txt") != "original\n" {
		t.Fatal(r)
	}
	r, err = f.deliver()
	must(t, err)
	if r.Receipts[0].Status != "confirmed" || git(t, repo, "show", "main:answer.txt") != "verified\n" || git(t, repo, "show", "main:untouched") != "keep\n" {
		t.Fatal(r)
	}
	if git(t, repo, "rev-parse", "main", "main^", "main^{tree}") != proof.Commit+"\n"+proof.BaseCommit+"\n"+proof.Tree+"\n" {
		t.Fatal(proof)
	}
	_, err = f.deliver()
	must(t, err)
	f.accept(t)
	if git(t, repo, "rev-list", "--count", "main") != "2\n" {
		t.Fatal("repeated promotion")
	}
}

func TestProjectReviewRejects(t *testing.T) {
	f, repo, foreign := projectFixture(t)
	base := f.profile.Patch.BaseCommit
	for _, policy := range []*PatchPolicy{
		{foreign, f.profile.Patch.Files},
		{base, map[string]string{"answer.txt": sum([]byte("wrong"))}},
		{base, map[string]string{"other.txt": sum([]byte("verified\n"))}},
	} {
		p := f.profile
		p.Patch = policy
		_, err := f.Review(p, f.review, "qa", f.path, true, "review")
		want(t, err, ErrConflict)
	}
	data := []byte("malformed patch")
	must(t, os.WriteFile(f.path, data, 0600))
	f.review.SHA256 = sum(data)
	_, err := f.Review(f.profile, f.review, "qa", f.path, true, "review")
	want(t, err, ErrConflict)
	if git(t, repo, "rev-parse", "main") != base+"\n" {
		t.Fatal("changed on rejected review")
	}
}

func TestProjectRejectsMovedHead(t *testing.T) {
	f, repo, foreign := projectFixture(t)
	f.accept(t)
	git(t, repo, "update-ref", "refs/heads/main", foreign, f.profile.Patch.BaseCommit)
	r, err := f.deliver()
	want(t, err, ErrConflict)
	if r.Receipts[0].Status != "failed" || git(t, repo, "rev-parse", "main") != foreign+"\n" {
		t.Fatal(r)
	}
}

func TestProjectReconcileLostResponse(t *testing.T) {
	f, repo, _ := projectFixture(t)
	a := &lost{Adapter: ProjectGit{}}
	f.Adapters["merge"] = a
	f.accept(t)
	_, err := f.deliver()
	want(t, err, ErrUnknown)
	must(t, os.Remove(f.path))
	restarted := Service{StateDir: f.StateDir, Adapters: LocalAdapters()}
	r, err := restarted.Reconcile(t.Context(), f.profile, f.order, "ops")
	must(t, err)
	if a.calls != 1 || r.Receipts[0].Status != "confirmed" || git(t, repo, "show", "main:answer.txt") != "verified\n" {
		t.Fatal(r)
	}
}
