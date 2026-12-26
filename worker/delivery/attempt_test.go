package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestForAttemptValidation(t *testing.T) {
	dir := t.TempDir()
	f := setup(t, Step{"branch", dir, "runs/{attempt}"})
	for _, attempt := range []string{"", ".", "..", "../x", "/tmp/file", "a/b", "a\\b", "a\x00b", "{attempt}", strings.Repeat("x", 129)} {
		if _, err := f.profile.ForAttempt(attempt); err == nil {
			t.Errorf("accepted attempt %q", attempt)
		}
	}
	for _, attempt := range []string{"run..other", "run.lock", "run."} {
		if _, err := f.profile.ForAttempt(attempt); err == nil {
			t.Errorf("accepted invalid Git ref for %q", attempt)
		}
	}
	for _, step := range []Step{
		{"branch", dir + "/{attempt}", "fixed"},
		{"branch", dir, "results/../{attempt}"},
		{"branch", dir, "results/{{attempt}}"},
		{"deploy", dir + "/{{attempt}}", ""},
		{"release", dir, "/{attempt}"},
		{"release", "https://example.invalid", "{attempt}"},
		{"branch", "relative", "{attempt}"},
		{"deploy", dir + "/{attempt}/other", ""},
		{"deploy", dir + "/../{attempt}", ""},
		{"deploy", dir + "/{attempt}/../{attempt}", ""},
		{"deploy", "relative/{attempt}", ""},
		{"merge", dir + "/{attempt}", ""},
		{"pr", dir + "/{attempt}", ""},
	} {
		f.profile.Steps[0] = step
		_, err := f.profile.ForAttempt("a1")
		want(t, err, ErrDenied)
		if _, err := NewGate(f.StateDir, f.profile); err == nil {
			t.Errorf("accepted template %+v", step)
		}
	}
	f.profile.Patch = &PatchPolicy{strings.Repeat("b", 40), map[string]string{"answer": "deleted"}}
	f.profile.Steps[0] = Step{"merge", dir, "main-{attempt}"}
	_, err := f.profile.ForAttempt("a1")
	want(t, err, ErrDenied)
	f.profile.Steps[0].Ref = "main"
	fixed, err := f.profile.ForAttempt("a1")
	must(t, err)
	if !equal(fixed, f.profile) {
		t.Fatal("changed a fixed plan")
	}
	fixed.Patch.Files["answer"] = sum(nil)
	fixed.Steps[0].Ref = "other"
	if f.profile.Patch.Files["answer"] != "deleted" || f.profile.Steps[0].Ref != "main" {
		t.Fatal("returned aliases into the trusted profile")
	}
}

func TestForAttemptServiceRejectsTemplatesBeforeJournal(t *testing.T) {
	dir := t.TempDir()
	for _, step := range []Step{
		{"branch", dir, "results/{attempt}"},
		{"release", dir, "v-{attempt}"},
		{"deploy", dir + "/{attempt}", ""},
	} {
		f := setup(t, step)
		_, err := f.Review(f.profile, f.review, "qa", f.path, true, "reviewed")
		want(t, err, ErrDenied)
		_, err = f.deliver()
		want(t, err, ErrDenied)
		_, err = f.Reconcile(t.Context(), f.profile, f.order, "ops")
		want(t, err, ErrDenied)
		if _, err := os.Stat(f.StateDir); !os.IsNotExist(err) {
			t.Fatal("raw template reached the journal")
		}
	}
}

func TestGateIndependentAttemptsAfterLostReply(t *testing.T) {
	repo, staging := remote(t), t.TempDir()
	base := setup(t, Step{"branch", repo, "results/{attempt}"}, Step{"release", repo, "v-{attempt}"}, Step{"deploy", staging + "/stage-{attempt}", ""})
	g := base.gate(t)
	identity := g.Identity()
	prepare := func(attempt, data string) fixture {
		t.Helper()
		f := base
		f.Adapters = LocalAdapters()
		f.review.ID, f.review.AttemptID, f.review.TaskID = attempt, attempt, "task-"+attempt
		f.order.AcceptanceID, f.order.ID = attempt, "delivery-"+attempt
		f.review.SHA256, f.order.SHA256 = sum([]byte(data)), sum([]byte(data))
		f.path = filepath.Join(t.TempDir(), "input")
		must(t, os.WriteFile(f.path, []byte(data), 0600))
		var err error
		f.profile, err = base.profile.ForAttempt(attempt)
		must(t, err)
		expected := []Step{{"branch", repo, "results/" + attempt}, {"release", repo, "v-" + attempt}, {"deploy", staging + "/stage-" + attempt, ""}}
		if !equal(f.profile.Steps, expected) {
			t.Fatal(f.profile.Steps)
		}
		f.checkGate(t, g, Record{})
		must(t, os.Mkdir(expected[2].Target, 0700))
		f.accept(t)
		return f
	}

	first := prepare("a1", "one")
	lostDeploy := &lost{Adapter: Directory{}}
	first.Adapters["deploy"] = lostDeploy
	_, err := first.deliver()
	want(t, err, ErrUnknown)
	must(t, os.Remove(first.path))
	first.checkGate(t, g, Record{})

	// A second task can publish while the first one's final reply is unknown.
	second := prepare("a2", "two")
	done, err := second.deliver()
	must(t, err)
	second.checkGate(t, g, done)
	restarted := base.gate(t)
	if identity != g.Identity() || identity != restarted.Identity() || identity == second.gate(t).Identity() {
		t.Fatal("identity did not pin the original template")
	}
	first.checkGate(t, restarted, Record{})
	reader := Service{StateDir: base.StateDir, Adapters: LocalAdapters()}
	recovered, err := reader.Reconcile(t.Context(), first.profile, first.order, "ops")
	must(t, err)
	first.checkGate(t, restarted, recovered)
	if lostDeploy.calls != 1 || recovered.Decision.ProfileSHA256 != first.profile.fingerprint() ||
		done.Decision.ProfileSHA256 != second.profile.fingerprint() || recovered.Decision.ProfileSHA256 == done.Decision.ProfileSHA256 {
		t.Fatal("replayed deployment or shared decision")
	}
	if git(t, repo, "show", "refs/heads/results/a1:package.bin") != "one" || git(t, repo, "show", "refs/tags/v-a2:package.bin") != "two" {
		t.Fatal("wrong Git contents")
	}
	// A trusted but different concrete plan cannot stand in for the first.
	other := second.gate(t)
	_, err = other.Check(t.Context(), "site", first.review.TaskID, first.review.ID, first.order.SHA256)
	want(t, err, ErrConflict)
	must(t, os.WriteFile(filepath.Join(staging, "stage-a1", "package.bin"), []byte("two"), 0600))
	_, err = g.Check(t.Context(), "site", first.review.TaskID, first.review.ID, first.order.SHA256)
	want(t, err, ErrConflict)
	second.checkGate(t, g, done)
}
