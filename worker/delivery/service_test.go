package delivery

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func want(t *testing.T, err, target error) {
	t.Helper()
	if !errors.Is(err, target) {
		t.Fatalf("expected %v, got %v", target, err)
	}
}

const payload = "verified\x00package\n"

type fixture struct {
	Service
	path    string
	profile Profile
	review  AcceptanceOrder
	order   DeliveryOrder
}

func setup(t *testing.T, steps ...Step) fixture {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "input")
	must(t, os.WriteFile(path, []byte(payload), 0600))
	expires := time.Now().UTC().Add(time.Hour)
	sha := sum([]byte(payload))
	p := Profile{Version: 1, ProjectID: "site", Reviewer: "qa", Publisher: "ops", Steps: steps}
	review := AcceptanceOrder{Order{"a1", "site", "qa", expires, sha}, "task", "attempt"}
	order := DeliveryOrder{Order{"d1", "site", "ops", expires, sha}, "a1", nil}
	for _, step := range steps {
		order.Actions = append(order.Actions, step.Kind)
	}
	return fixture{Service{filepath.Join(dir, "journal"), LocalAdapters()}, path, p, review, order}
}
func (f fixture) accept(t *testing.T) {
	t.Helper()
	_, err := f.Review(f.profile, f.review, "qa", f.path, true, "reviewed")
	must(t, err)
}
func (f fixture) deliver() (Record, error) {
	return f.Deliver(context.Background(), f.profile, f.order, "ops", f.path)
}
func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	c := exec.Command("git", args...)
	c.Dir = dir
	c.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_ALLOW_PROTOCOL="}
	out, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return string(out)
}
func remote(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	git(t, dir, "init", "--bare", "--template=", ".")
	return dir
}

func TestNoPublicationWithoutExactReviewAndPlan(t *testing.T) {
	dest := t.TempDir()
	f := setup(t, Step{"deploy", dest, ""})
	_, err := f.deliver()
	want(t, err, ErrDenied)
	_, err = f.Review(f.profile, f.review, "ops", f.path, true, "spoofed")
	want(t, err, ErrDenied)
	bad := f.review
	bad.SHA256 = strings.Repeat("0", 64)
	_, err = f.Review(f.profile, bad, "qa", f.path, true, "wrong digest")
	want(t, err, ErrDigest)
	f.accept(t)
	f.accept(t)
	_, err = f.Review(f.profile, f.review, "qa", f.path, false, "changed")
	want(t, err, ErrConflict)
	for _, change := range []func(*fixture){
		func(x *fixture) { x.profile.Steps = []Step{{"deploy", t.TempDir(), ""}} },
		func(x *fixture) { x.order.SHA256 = sum(nil) },
		func(x *fixture) { x.order.Owner = "qa" },
		func(x *fixture) { x.order.ExpiresAt = time.Now().Add(-time.Hour) },
		func(x *fixture) { x.order.ProjectID = "different" },
		func(x *fixture) { x.order.Actions = []string{"release"} },
		func(x *fixture) { x.order.Actions = nil },
		func(x *fixture) { x.order.AcceptanceID = "../a1" },
	} {
		x := f
		change(&x)
		_, err = x.deliver()
		want(t, err, ErrDenied)
	}
	must(t, os.WriteFile(f.path, []byte("changed"), 0600))
	_, err = f.deliver()
	want(t, err, ErrDigest)
	files, err := os.ReadDir(dest)
	must(t, err)
	if len(files) != 0 {
		t.Fatal("unexpected publication")
	}
	r, err := f.Status("site", "a1")
	must(t, err)
	if r.Delivery != nil {
		t.Fatal("unauthorized order persisted")
	}
}

func TestRejectedDecision(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	r, err := f.Review(f.profile, f.review, "qa", f.path, false, "missing criteria")
	must(t, err)
	if r.Decision.Accepted || r.Decision.Reason != "missing criteria" {
		t.Fatal(r)
	}
	_, err = f.deliver()
	want(t, err, ErrDenied)
}

func TestRealGitTagAndDirectory(t *testing.T) {
	repo, dest := remote(t), t.TempDir()
	f := setup(t, Step{"branch", repo, "results/run-1"}, Step{"release", repo, "v1"}, Step{"deploy", dest, ""})
	f.accept(t)
	r, err := f.deliver()
	must(t, err)
	if len(r.Receipts) != 3 {
		t.Fatal(r)
	}
	for i, rec := range r.Receipts {
		if rec.Status != "confirmed" || rec.Kind != f.order.Actions[i] || !strings.Contains(rec.Evidence, f.order.SHA256) {
			t.Fatal(rec)
		}
	}
	branch := git(t, repo, "rev-parse", "refs/heads/results/run-1")
	if branch != git(t, repo, "rev-parse", "refs/tags/v1") || git(t, repo, "show", "refs/heads/results/run-1:package.bin") != payload {
		t.Fatal("bad remote contents")
	}
	data, err := os.ReadFile(filepath.Join(dest, "package.bin"))
	must(t, err)
	if string(data) != payload {
		t.Fatal("bad deployment")
	}
	second, err := f.deliver()
	must(t, err)
	if !equal(second, r) {
		t.Fatal("changed on replay")
	}
	f.order.ID = "d2"
	_, err = f.deliver()
	want(t, err, ErrConflict)
	f.order.ID = "d1"
	git(t, repo, "update-ref", "-d", "refs/tags/v1")
	_, err = f.deliver()
	want(t, err, ErrConflict)
	if git(t, repo, "tag", "--list") != "" {
		t.Fatal("silently recreated deleted ref")
	}
}

type lost struct {
	Adapter
	calls int
	hide  bool
	skip  bool
}

func (a *lost) Apply(ctx context.Context, r Request, b []byte) error {
	a.calls++
	if !a.skip {
		if err := a.Adapter.Apply(ctx, r, b); err != nil {
			return err
		}
	}
	a.hide = true
	return errors.New("reply lost")
}
func (a *lost) Inspect(ctx context.Context, r Request) (string, error) {
	if a.hide {
		return "", errors.New("read unavailable")
	}
	return a.Adapter.Inspect(ctx, r)
}

func TestLostReplyRealRemoteAndRestart(t *testing.T) {
	repo := remote(t)
	f := setup(t, Step{"branch", repo, "accepted"}, Step{"release", repo, "v2"})
	a := &lost{Adapter: LocalGit{}}
	f.Adapters["branch"] = a
	f.accept(t)
	r, err := f.deliver()
	want(t, err, ErrUnknown)
	if r.Receipts[0].Status != "unknown" || r.Receipts[1].Status != "pending" {
		t.Fatal(r)
	}
	if git(t, repo, "show", "accepted:package.bin") != payload {
		t.Fatal("missing publication")
	}
	restarted := Service{f.StateDir, LocalAdapters()}
	onDisk, err := restarted.Status("site", "a1")
	must(t, err)
	if !equal(onDisk, r) {
		t.Fatal("unconfirmed write lost on restart")
	}
	must(t, os.Remove(f.path))
	r, err = restarted.Reconcile(t.Context(), f.profile, f.order, "ops")
	must(t, err)
	if r.Receipts[0].Status != "confirmed" || r.Receipts[1].Status != "pending" || git(t, repo, "tag", "--list") != "" {
		t.Fatal(r)
	}
	must(t, os.WriteFile(f.path, []byte(payload), 0600))
	a.hide = false
	r, err = f.deliver()
	must(t, err)
	if a.calls != 1 || r.Receipts[1].Status != "confirmed" {
		t.Fatal(r, a.calls)
	}
}

func TestUnknownAbsentNeverBlindlyRepeated(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	a := &lost{Adapter: Directory{}, skip: true}
	f.Adapters["deploy"] = a
	f.accept(t)
	for range 3 {
		a.hide = false
		_, err := f.deliver()
		want(t, err, ErrUnknown)
	}
	if a.calls != 1 {
		t.Fatal("repeated unknown write")
	}
}

func TestConflictingGitRefBlocksFollowingSteps(t *testing.T) {
	repo := remote(t)
	step := Step{"branch", repo, "occupied"}
	f := setup(t, step, Step{"release", repo, "v1"})
	prior := []byte("other package")
	must(t, LocalGit{}.Apply(t.Context(), Request{Step: step, SHA256: sum(prior)}, prior))
	f.accept(t)
	r, err := f.deliver()
	want(t, err, ErrConflict)
	if r.Receipts[0].Status != "failed" || r.Receipts[1].Status != "pending" || git(t, repo, "show", "occupied:package.bin") != string(prior) {
		t.Fatal(r)
	}
}

func TestUnsupportedAndInvalidTargets(t *testing.T) {
	f := setup(t, Step{"pr", "inbox", ""}, Step{"merge", "main", ""}, Step{"terminal", "task", ""})
	f.accept(t)
	r, err := f.deliver()
	want(t, err, ErrUnsupported)
	if len(r.Receipts) != 3 {
		t.Fatal(r)
	}
	for _, rec := range r.Receipts {
		if rec.Status != "pending" {
			t.Fatal(rec)
		}
	}
	for _, step := range []Step{{"branch", "https://invalid.invalid", "x"}, {"branch", remote(t), "../escape"}} {
		_, err := LocalGit{}.Inspect(t.Context(), Request{Step: step})
		want(t, err, ErrDenied)
	}
}

type counter struct {
	Directory
	writes int
}

func (c *counter) Apply(ctx context.Context, r Request, b []byte) error {
	c.writes++
	return c.Directory.Apply(ctx, r, b)
}
func TestConcurrentOrders(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	a := new(counter)
	f.Adapters["deploy"] = a
	f.accept(t)
	var wg sync.WaitGroup
	for range 6 {
		wg.Go(func() {
			if _, err := f.deliver(); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if a.writes != 1 {
		t.Fatal(a.writes)
	}
}

func TestNewIDsCannotBypassUnknownDestination(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	a := &lost{Adapter: Directory{}, skip: true}
	f.Adapters["deploy"] = a
	f.accept(t)
	_, err := f.deliver()
	want(t, err, ErrUnknown)
	f.review.ID = "new-review"
	f.order.AcceptanceID = f.review.ID
	f.order.ID = "new-delivery"
	f.accept(t)
	a.hide = false
	_, err = f.deliver()
	want(t, err, ErrUnknown)
	if a.calls != 1 {
		t.Fatal("bypassed unknown effect by changing order IDs")
	}
}

func TestDirectoryRefusesForeignContentAndLinks(t *testing.T) {
	for _, link := range []bool{false, true} {
		dir := t.TempDir()
		f := setup(t, Step{"deploy", dir, ""})
		target := filepath.Join(dir, "package.bin")
		if link {
			must(t, os.Symlink(f.path, target))
		} else {
			must(t, os.WriteFile(target, []byte("existing"), 0600))
		}
		f.accept(t)
		r, err := f.deliver()
		want(t, err, ErrConflict)
		if r.Receipts[0].Status != "failed" {
			t.Fatal(r)
		}
		if link {
			_, err = os.Readlink(target)
			must(t, err)
		} else {
			b, err := os.ReadFile(target)
			must(t, err)
			if string(b) != "existing" {
				t.Fatal("overwritten")
			}
		}
	}
}

// Exit inside Apply, after the recipient has committed but before the service
// can inspect it, save a receipt or explicitly release the process lock.
type crashAfterRef struct{ LocalGit }

func (a crashAfterRef) Apply(ctx context.Context, r Request, b []byte) error {
	if err := a.LocalGit.Apply(ctx, r, b); err != nil {
		return err
	}
	os.Exit(73)
	return nil
}

func TestCrashBetweenGitWriteAndReceipt(t *testing.T) {
	const env = "FORGE_DELIVERY_TEST_CHILD_DIR"
	if dir := os.Getenv(env); dir != "" {
		child := Service{filepath.Join(dir, "journal"), map[string]Adapter{"branch": crashAfterRef{}}}
		saved, err := child.Status("site", "a1")
		must(t, err)
		p := Profile{Version: 1, ProjectID: "site", Reviewer: "qa", Publisher: "ops", Steps: saved.Steps}
		o := DeliveryOrder{Order{"d1", "site", "ops", saved.Decision.Order.ExpiresAt, saved.Decision.Order.SHA256}, "a1", []string{"branch"}}
		_, err = child.Deliver(t.Context(), p, o, "ops", filepath.Join(dir, "input"))
		t.Fatalf("child did not exit inside Apply: %v", err)
	}
	f := setup(t, Step{"branch", remote(t), "after-crash"})
	f.accept(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestCrashBetweenGitWriteAndReceipt$")
	cmd.Env = append(os.Environ(), env+"="+filepath.Dir(f.path))
	out, err := cmd.CombinedOutput()
	if !exitCode(err, 73) {
		t.Fatalf("expected interrupted child: %v %s", err, out)
	}
	r, err := f.Status("site", "a1")
	must(t, err)
	if len(r.Receipts) != 1 || r.Receipts[0].Status != "unknown" {
		t.Fatal(r)
	}
	r, err = f.Reconcile(ctx, f.profile, f.order, "ops")
	must(t, err)
	if r.Receipts[0].Status != "confirmed" {
		t.Fatal(r)
	}
}
