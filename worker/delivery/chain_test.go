package delivery

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func chainFixture(t *testing.T) (fixture, *Gate, string, string) {
	t.Helper()
	f, repo, foreign := projectFixture(t)
	f.profile.Chain = &ChainPolicy{BaseCommit: f.profile.Patch.BaseCommit}
	f.profile.Patch = nil
	return f, f.gate(t), repo, foreign
}

// Prepare an independent index and freeze the tree before handing off a patch.
func chainCandidate(t *testing.T, f fixture, base, attempt string) fixture {
	t.Helper()
	repo, work := f.profile.Steps[0].Target, t.TempDir()
	run := func(args ...string) string {
		return git(t, repo, append([]string{"--work-tree=" + work}, args...)...)
	}
	run("read-tree", base)
	must(t, os.WriteFile(filepath.Join(work, "answer.txt"), []byte(attempt+"\n"), 0600))
	run("add", "answer.txt")
	tree := strings.TrimSpace(run("write-tree"))
	patch := []byte(run("diff", "--cached", "--no-renames", "--full-index", base))
	f.path = filepath.Join(work, "result.patch")
	must(t, os.WriteFile(f.path, patch, 0600))
	f.review.ID, f.review.AttemptID, f.review.TaskID = attempt, attempt, "task-"+attempt
	f.order.ID, f.order.AcceptanceID = "ship-"+attempt, attempt
	f.review.SHA256, f.order.SHA256 = sum(patch), sum(patch)
	f.Adapters = LocalAdapters()
	var err error
	f.profile, err = f.profile.ForVerified(attempt, base, tree)
	must(t, err)
	return f
}

func TestChainSequentialAndRecovered(t *testing.T) {
	f, g, repo, foreign := chainFixture(t)
	root := f.profile.Chain.BaseCommit
	checkTip := func(want string) {
		t.Helper()
		target, base, err := g.NextBase(t.Context(), "site", root)
		must(t, err)
		if target != repo || base != want {
			t.Fatalf("got %q %q, want %q %q", target, base, repo, want)
		}
	}
	blocked := func() {
		t.Helper()
		target, base, err := g.NextBase(t.Context(), "site", root)
		if err == nil || target != "" || base != "" {
			t.Fatalf("issued a base on an unconfirmed chain: %q %q %v", target, base, err)
		}
	}
	checkTip(root)
	if _, err := os.Stat(f.StateDir); !os.IsNotExist(err) {
		t.Fatal("initial read created state")
	}
	first := chainCandidate(t, f, root, "z1")
	checkCurrent := func() {
		t.Helper()
		target, base, err := g.CurrentBase(t.Context(), "site", root, first.review.ID)
		must(t, err)
		if target != repo || base != root {
			t.Fatalf("changed current input: %q %q", target, base)
		}
	}
	checkCurrent()
	first.accept(t)
	blocked()
	checkCurrent()
	if _, _, err := g.CurrentBase(t.Context(), "site", root, "other"); err == nil {
		t.Fatal("resumed a different attempt over a pending review")
	}
	first.checkGate(t, g, Record{})
	lostMerge := &lost{Adapter: ProjectGit{}}
	first.Adapters["merge"] = lostMerge
	_, err := first.deliver()
	want(t, err, ErrUnknown)
	must(t, os.Remove(first.path))
	blocked()
	checkCurrent()
	first.checkGate(t, g, Record{})
	if got := git(t, repo, "show", "main:answer.txt"); got != "z1\n" {
		t.Fatal(got)
	}
	s := Service{StateDir: f.StateDir, Adapters: LocalAdapters()}
	record, err := s.Status("site", first.review.ID)
	must(t, err)
	proof := record.Decision.Proof
	plan, err := f.profile.ForVerified(first.review.ID, proof.BaseCommit, proof.Tree)
	must(t, err)
	reconcile := func() (Record, error) {
		return s.Reconcile(t.Context(), plan, first.order, "ops")
	}
	one, err := reconcile()
	must(t, err)
	checkTip(proof.Commit)
	first.checkGate(t, g, one)

	second := chainCandidate(t, f, proof.Commit, "a2")
	second.accept(t)
	two, err := second.deliver()
	must(t, err)
	tip := two.Decision.Proof.Commit
	checkTip(tip)
	g = f.gate(t)
	changed := f.profile.clone()
	changed.Publisher = "other"
	other, err := NewGate(f.StateDir, changed)
	must(t, err)
	if _, _, err = other.NextBase(t.Context(), "site", root); err == nil {
		t.Fatal("accepted the chain under a different profile")
	}
	first.checkGate(t, g, one)
	second.checkGate(t, g, two)
	again, err := reconcile()
	must(t, err)
	if !equal(again, one) || lostMerge.calls != 1 || git(t, repo, "rev-list", "--count", "main") != "3\n" ||
		git(t, repo, "show", "main:answer.txt") != "a2\n" || git(t, repo, "rev-parse", "main^") != proof.Commit+"\n" {
		t.Fatal("incorrect chain or repeated merge")
	}
	for _, head := range []string{foreign, root, proof.Commit} {
		git(t, repo, "update-ref", "refs/heads/main", head, tip)
		blocked()
		_, err = reconcile()
		want(t, err, ErrConflict)
		_, err = g.Check(t.Context(), "site", first.review.TaskID, first.review.ID, first.order.SHA256)
		want(t, err, ErrConflict)
		git(t, repo, "update-ref", "refs/heads/main", tip, head)
	}

	original, err := os.ReadFile(f.journal())
	must(t, err)
	for name, change := range map[string]func(map[string]*Record){
		"missing parent": func(records map[string]*Record) { delete(records, "z1") },
		"missing tip":    func(records map[string]*Record) { delete(records, "a2") },
		"foreign plan":   func(records map[string]*Record) { records["z1"].Decision.ProfileSHA256 = sum(nil) },
		"receipt":        func(records map[string]*Record) { records["z1"].Receipts[0].Evidence = "forged" },
		"unknown": func(records map[string]*Record) {
			records["z1"].Receipts[0].Status = "unknown"
			records["z1"].Receipts[0].Evidence = ""
		},
		"wrong tree even with matching journal": func(records map[string]*Record) {
			r := records["z1"]
			r.Decision.Proof.Tree = two.Decision.Proof.Tree
			bad, err := f.profile.ForVerified("z1", root, r.Decision.Proof.Tree)
			must(t, err)
			r.Decision.ProfileSHA256 = bad.fingerprint()
			r.Receipts[0].Evidence = r.Decision.Proof.evidence("refs/heads/main", first.order.SHA256)
		},
	} {
		t.Log(name)
		var records map[string]*Record
		must(t, json.Unmarshal(original, &records))
		change(records)
		data, err := json.Marshal(records)
		must(t, err)
		must(t, os.WriteFile(f.journal(), data, 0600))
		blocked()
	}
	must(t, os.WriteFile(f.journal(), original, 0600))
	checkTip(tip)
}

func TestChainRejectsWrongTreeAndMovedBase(t *testing.T) {
	f, g, repo, foreign := chainFixture(t)
	root := f.profile.Chain.BaseCommit
	bad := chainCandidate(t, f, root, "run")
	var err error
	bad.profile, err = f.profile.ForVerified("run", root, strings.TrimSpace(git(t, repo, "rev-parse", "main^{tree}")))
	must(t, err)
	_, err = bad.Review(bad.profile, bad.review, "qa", bad.path, true, "wrong tree")
	want(t, err, ErrConflict)
	if _, err = f.Status("site", "run"); !os.IsNotExist(err) {
		t.Fatal("recorded a wrong tree", err)
	}
	other := chainCandidate(t, f, foreign, "foreign")
	git(t, repo, "update-ref", "refs/heads/main", foreign, root)
	_, err = other.Review(other.profile, other.review, "qa", other.path, true, "foreign")
	want(t, err, ErrConflict)
	git(t, repo, "update-ref", "refs/heads/main", root, foreign)
	valid := chainCandidate(t, f, root, "run")
	valid.accept(t)
	_, err = bad.deliver()
	want(t, err, ErrDenied)
	git(t, repo, "update-ref", "refs/heads/main", foreign, root)
	_, err = valid.deliver()
	want(t, err, ErrConflict)
	if git(t, repo, "rev-parse", "main") != foreign+"\n" {
		t.Fatal("replaced a moved head")
	}
	_, _, err = g.NextBase(t.Context(), "site", root)
	if err == nil {
		t.Fatal("advanced past an unfinished delivery")
	}
}

func TestChainPolicy(t *testing.T) {
	f, g, _, foreign := chainFixture(t)
	root := f.profile.Chain.BaseCommit
	if !g.ChainEnabled() {
		t.Fatal("missing chain")
	}
	_, _, err := g.NextBase(t.Context(), "other", root)
	want(t, err, ErrDenied)
	_, _, err = g.NextBase(t.Context(), "site", foreign)
	want(t, err, ErrDenied)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, _, err = g.NextBase(ctx, "site", root)
	want(t, err, context.Canceled)
	_, err = f.profile.ForAttempt("attempt")
	want(t, err, ErrDenied)
	_, err = f.Review(f.profile, f.review, "qa", f.path, true, "raw plan")
	want(t, err, ErrDenied)
	for _, change := range []func(*Profile){
		func(p *Profile) { p.Chain.BaseCommit = "main" },
		func(p *Profile) { p.Patch = &PatchPolicy{root, map[string]string{"a": "deleted"}} },
		func(p *Profile) { p.Steps = append(p.Steps, Step{"deploy", t.TempDir(), ""}) },
		func(p *Profile) { p.Steps[0].Kind = "branch" },
		func(p *Profile) { p.Steps[0].Ref = "" },
		func(p *Profile) { p.Steps[0].Ref = "main/{attempt}" },
		func(p *Profile) { p.Steps[0].Target = "https://example.invalid/repo" },
		func(p *Profile) { p.Steps[0].Target += "/{attempt}" },
	} {
		p := f.profile.clone()
		change(&p)
		_, err = NewGate(f.StateDir, p)
		want(t, err, ErrDenied)
		_, err = p.ForVerified("run", root, foreign)
		want(t, err, ErrDenied)
	}
	for _, args := range [][3]string{{"../run", root, foreign}, {"run", "main", foreign}, {"run", root, ""}, {"run", root, strings.Repeat("a", 64)}} {
		_, err = f.profile.ForVerified(args[0], args[1], args[2])
		want(t, err, ErrDenied)
	}
	plain := setup(t, Step{"deploy", "/srv/stage/{attempt}", ""})
	plain.StateDir = "/srv/state"
	off := plain.gate(t)
	// Identity of this exact template in 6bc7046, before chain support.
	if off.Identity() != "e9e47fe8ec4ef1709181fd2d8da7109f876633fba069f2a3f5eeee168717d3f6" {
		t.Fatal("changed the legacy profile identity")
	}
	repo, tip, err := off.NextBase(t.Context(), "", "")
	must(t, err)
	if off.ChainEnabled() || repo != "" || tip != "" {
		t.Fatal("enabled a chain without a policy")
	}
	got, err := plain.profile.ForVerified("a1", "", "")
	must(t, err)
	expected, err := plain.profile.ForAttempt("a1")
	must(t, err)
	if !equal(got, expected) {
		t.Fatal("changed a regular plan")
	}
}

func TestChainMissingEffectStaysUnknown(t *testing.T) {
	f, g, repo, _ := chainFixture(t)
	root := f.profile.Chain.BaseCommit
	current := chainCandidate(t, f, root, "run")
	current.accept(t)
	adapter := &lost{Adapter: ProjectGit{}, skip: true}
	current.Adapters["merge"] = adapter
	_, err := current.deliver()
	want(t, err, ErrUnknown)
	adapter.hide = false
	_, err = current.Reconcile(t.Context(), current.profile, current.order, "ops")
	want(t, err, ErrUnknown)
	_, err = current.deliver()
	want(t, err, ErrUnknown)
	_, _, err = g.NextBase(t.Context(), "site", root)
	want(t, err, ErrUnknown)
	current.checkGate(t, g, Record{})
	if adapter.calls != 1 || git(t, repo, "rev-parse", "main") != root+"\n" {
		t.Fatal("repeated an unconfirmed action")
	}
}
