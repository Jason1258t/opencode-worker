package dispatch

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/brokertest"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
	"forge.local/worker/strictjson"
)

// Lose both the acknowledgement and the first readback of a real local
// commit's simulated push. The PR must not run until the push is confirmed.
type simulatedGitHub struct {
	pushes, creates int
	hidden          bool
}

func (h *simulatedGitHub) Apply(_ context.Context, r delivery.Request, _ []byte) error {
	if r.Kind == "branch" {
		h.pushes++
		h.hidden = true
		return errors.New("lost push reply")
	}
	h.creates++
	return nil
}

func (h *simulatedGitHub) Inspect(_ context.Context, r delivery.Request) (string, error) {
	if h.hidden {
		return "", errors.New("read unavailable")
	}
	if r.Kind == "branch" && h.pushes > 0 {
		return "refs/heads/" + r.Ref + " " + r.Proof.Commit, nil
	}
	if r.Kind == "pull_request" && h.creates > 0 {
		return "https://github.com/test/site/pull/42 " + r.Proof.Commit, nil
	}
	return "", nil
}

func chainFixture(t *testing.T) (*Dispatcher, *fixtureSource, office.Config, delivery.Profile, func() *Dispatcher) {
	t.Helper()
	d, src, _, reopen := fixture(t)
	work := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = work
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1"}
		b, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(err, string(b))
		}
		return string(b)
	}
	run("init", "-q", "--template=", "-b", "work")
	run("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed", "--allow-empty")
	repo := filepath.Join(t.TempDir(), "work.git")
	run("clone", "-q", "--bare", "--no-hardlinks", "--template=", ".", repo)
	c := &src.items[0]
	c.BaseCommit = strings.TrimSpace(run("rev-parse", "HEAD"))
	check(t, os.WriteFile(filepath.Join(work, "result"), []byte("new\n"), 0600))
	run("add", "result")
	c.Tree = strings.TrimSpace(run("write-tree"))
	src.file.Data = []byte(run("diff", "--cached", "--full-index", c.BaseCommit))
	c.SHA256 = hash(src.file.Data)
	src.file.Meta.SHA256, src.file.Meta.SizeBytes = c.SHA256, int64(len(src.file.Data))
	var roster office.Config
	check(t, strictjson.Read("../worker/office/example.json", &roster))
	p := d.profile
	p.Chain = &delivery.ChainPolicy{BaseCommit: c.BaseCommit}
	p.Steps = []delivery.Step{
		{Kind: "merge", Target: repo, Ref: "work"},
		{Kind: "branch", Target: repo, Ref: "forge/test"},
		{Kind: "pull_request", Target: repo, Ref: "forge/test"},
	}
	return d, src, roster, p, reopen
}

func TestRemoteChainDispatchRestart(t *testing.T) {
	nc, restart := brokertest.Start(t)
	ctx, cancel := context.WithTimeout(t.Context(), 70*time.Second)
	defer cancel()
	bus, err := exchange.Open(ctx, nc, "site", "delivery")
	check(t, err)
	d, src, roster, p, _ := chainFixture(t)
	c := &src.items[0]
	remote := &simulatedGitHub{}
	open := func() {
		d, err = New(d.policy, roster, p, d.service.StateDir, src, d.store)
		check(t, err)
		d.service.Adapters["branch"] = remote
		d.service.Adapters["pull_request"] = remote
	}
	open()
	c.DeliveryID = d.identity
	check(t, d.Poll(ctx, bus))
	_, ship := ids(c.AttemptID)
	if err = bus.Take(ctx, "delivery", d); !errors.Is(err, delivery.ErrUnknown) {
		t.Fatal(err)
	}
	open()
	bus, err = exchange.Open(ctx, restart(), "site", "delivery")
	check(t, err)
	check(t, d.Poll(ctx, bus))
	if remote.pushes != 1 || remote.creates != 0 {
		t.Fatal("replayed unconfirmed write")
	}
	g, err := d.grant(ctx, ship)
	check(t, err)
	remote.hidden = false
	if _, err = d.Lookup(ctx, message(g.Order)); !errors.Is(err, exchange.ErrUncertain) {
		t.Fatal(err)
	}
	if remote.creates != 0 {
		t.Fatal("lookup performed write")
	}
	items := src.items
	src.items = nil
	check(t, d.Poll(ctx, bus))
	if remote.creates != 0 {
		t.Fatal("resumed without active authority")
	}
	src.items = items
	check(t, d.Poll(ctx, bus))
	if remote.pushes != 1 || remote.creates != 1 {
		t.Fatal("failed to resume pending PR")
	}
	check(t, bus.Take(ctx, "delivery", d))
	check(t, d.Poll(ctx, bus))
	o, err := d.step(ctx, "release", ship, "show", office.Request{})
	check(t, err)
	if o.State != "approved" || remote.pushes != 1 || remote.creates != 1 {
		t.Fatal("missing or duplicate approval")
	}
}
