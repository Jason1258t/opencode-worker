package worker

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/localstore"
)

type testChain struct {
	repo, initial string
	review        atomic.Value
	tip           atomic.Value
	proof         atomic.Value
	rejectAt      int32
	calls         atomic.Int32
}

func (g *testChain) Identity() string   { return "chain-profile" }
func (g *testChain) ChainEnabled() bool { return true }
func (g *testChain) NextBase(_ context.Context, project, initial string) (string, string, error) {
	if project != "site" || initial != g.initial || g.calls.Add(1) == g.rejectAt || g.review.Load() != nil {
		return "", "", ts.ErrConflict
	}
	return g.repo, g.tip.Load().(string), nil
}
func (g *testChain) CurrentBase(_ context.Context, project, initial, attempt string) (string, string, error) {
	if project != "site" || initial != g.initial || attempt == "" || (g.review.Load() != nil && g.review.Load() != attempt) {
		return "", "", ts.ErrConflict
	}
	return g.repo, g.tip.Load().(string), nil
}
func (g *testChain) Check(_ context.Context, project, task, attempt, sha string) ([]st.Receipt, error) {
	if g.proof.Load() == [4]string{project, task, attempt, sha} {
		return []st.Receipt{{Kind: "merge", OperationID: "apply-" + attempt, Status: "confirmed"}}, nil
	}
	return nil, nil
}

func chainGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "/usr/bin/git", args...)
	cmd.Dir = dir
	cmd.Env = []string{"HOME=" + dir, "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	data, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatal(args, err, string(data))
	}
	return strings.TrimSpace(string(data))
}

func newChain(t *testing.T) (*deliveryFixture, *testChain) {
	t.Helper()
	f, repo := queuedDelivery(t)
	g := &testChain{repo: filepath.Join(t.TempDir(), "target.git"), initial: chainGit(t, repo, "rev-parse", "HEAD")}
	chainGit(t, repo, "clone", "--bare", "--local", "--no-hardlinks", "--template=", "--", repo, g.repo)
	chainGit(t, g.repo, "update-ref", "refs/heads/work", g.initial)
	g.tip.Store(g.initial)
	return f, g
}

func TestChainNextTaskUsesDeliveredTree(t *testing.T) {
	f, gate := newChain(t)
	ctx := t.Context()
	first := f.open(t, gate)
	if f.cfg.Worker.MaxContractors <= 1 || f.w.supervisor.limit != 1 || first.Git.Commit != gate.initial {
		t.Fatal("chain was not serialized or pinned")
	}
	f.until(t, "delivering")
	f.statuses(t, "running", "blocked")
	// The delivery fixture applies the exact first patch to the bare branch.
	// Its default HEAD and the configured working checkout stay at the initial commit.
	chainGit(t, gate.repo, "read-tree", gate.initial)
	chainGit(t, gate.repo, "apply", "--cached", filepath.Join(first.Workspace, "result.patch"))
	tree := chainGit(t, gate.repo, "write-tree")
	if tree != first.Git.Result.Tree {
		t.Fatal("wrong published tree")
	}
	tip := chainGit(t, gate.repo, "-c", "user.name=fixture", "-c", "user.email=test@invalid", "commit-tree", tree, "-p", gate.initial, "-m", "delivered")
	chainGit(t, gate.repo, "update-ref", "refs/heads/work", tip, gate.initial)
	gate.tip.Store(tip)
	q := Request{Version: 1, WorkerID: "home", Op: "delivery pending", Args: []string{"site"}}
	pending := func() []DeliveryCandidate {
		v, err := f.w.Local(ctx, q)
		must(t, err)
		return v.([]DeliveryCandidate)
	}
	if len(pending()) != 0 {
		t.Fatal("offered a patch after a branch change")
	}
	gate.proof.Store([4]string{"site", f.parent.TaskID, first.Claim.AttemptID, first.Git.Result.SHA256})
	// Recover after publication, then reconcile the simulated lost Finish.
	f.open(t, gate)
	done := f.until(t, "finishing")
	done.NextCheck = time.Time{}
	must(t, f.w.tick(ctx))
	if len(f.w.durable.Attempts) != 2 || done.Status != "completed" {
		t.Fatal("did not progress to the child")
	}
	second := f.w.durable.Attempts[1]
	if second.Claim.Key != f.child || second.Git.Commit != tip || second.Git.ProfileID != first.Git.ProfileID ||
		second.Git.DeliveryID != first.Git.DeliveryID || f.w.supervisor.contractor.Commit != gate.initial {
		t.Fatal("lost chain or original identity")
	}
	for second.Stage == "running" || second.Stage == "verifying" {
		if time.Now().After(second.Due) {
			t.Fatal("second task timed out")
		}
		must(t, f.w.tick(ctx))
		time.Sleep(10 * time.Millisecond)
	}
	if second.Stage != "delivering" {
		t.Fatal(second.Stage, second.Git.Result.Reason)
	}
	data, err := os.ReadFile(filepath.Join(second.Workspace, "work", "answer.txt"))
	must(t, err)
	if !strings.HasPrefix(string(data), "ACCEPT\n") || !strings.Contains(string(data), "next\n") {
		t.Fatal("missing earlier edits", string(data))
	}
	// A second independent task cannot start while this delivery holds the slot.
	third, err := f.remote.Create(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "third"}, "site", ts.Fields{Title: "unrelated"})
	must(t, err)
	_, err = f.remote.Enqueue(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "queue-third"}, third.Key, third.Revision)
	must(t, err)
	f.w.provisioner.next = time.Time{}
	must(t, f.w.tick(ctx))
	if len(f.w.durable.Attempts) != 2 {
		t.Fatal("parallel work on a single branch")
	}
	gate.review.Store("foreign")
	if len(pending()) != 0 {
		t.Fatal("accepted another review")
	}
	gate.review.Store(second.Claim.AttemptID)
	if _, _, err := gate.NextBase(ctx, "site", gate.initial); err == nil {
		t.Fatal("new launch allowed during review")
	}
	items := pending()
	if len(items) != 1 || items[0].BaseCommit != tip || items[0].Tree != second.Git.Result.Tree || items[0].Tree == tree || items[0].ProfileID != first.Git.ProfileID {
		t.Fatal("unexpected candidate", items)
	}
	f.statuses(t, "done", "running")
}

func TestChainRejectsForeignHead(t *testing.T) {
	for _, test := range []struct {
		name   string
		reject int32
	}{{"before launch", 1}, {"during checkout", 2}} {
		t.Run(test.name, func(t *testing.T) {
			f, gate := newChain(t)
			gate.rejectAt = test.reject
			a := f.open(t, gate)
			f.until(t, "interrupted")
			if _, err := os.Stat(filepath.Join(a.Workspace, "home")); !os.IsNotExist(err) || a.ReportID != "" || f.remote.calls != 0 {
				t.Fatal("harness ran after foreign HEAD")
			}
			restarted := f.open(t, gate)
			if restarted.Stage != "interrupted" || gate.calls.Load() != test.reject {
				t.Fatal("retried interrupted chain")
			}
			f.statuses(t, "running", "blocked")
		})
	}
}

func TestChainRegistrationRecoveryRefusesAnotherBase(t *testing.T) {
	f, gate := newChain(t)
	ctx := t.Context()
	h, err := localstore.Open(filepath.Join(t.TempDir(), "sessions"))
	must(t, err)
	t.Cleanup(func() { h.Close() })
	sessions := &lostSession{SessionStorage: h}
	f.w, err = Open(ctx, f.cfg, Ports{Tasks: f.remote, Sessions: sessions, Delivery: gate})
	must(t, err)
	a := f.w.durable.Attempts[0]
	if a.Stage != "registering" || a.Git.Commit != gate.initial || a.Git.Fence == "" || a.Git.BaseID == "" || sessions.calls != 1 {
		t.Fatal("missing durable launch intent")
	}
	tree := chainGit(t, gate.repo, "rev-parse", gate.initial+"^{tree}")
	foreign := chainGit(t, gate.repo, "-c", "user.name=fixture", "-c", "user.email=test@invalid", "commit-tree", tree, "-p", gate.initial, "-m", "other")
	chainGit(t, gate.repo, "update-ref", "refs/heads/work", foreign, gate.initial)
	gate.tip.Store(foreign)
	a.NextCheck = time.Time{}
	must(t, f.w.save())
	recovered := f.open(t, gate)
	if recovered.Stage != "interrupted" || recovered.Git.Commit != gate.initial || len(f.w.supervisor.jobs) != 0 || f.remote.calls != 0 {
		t.Fatal("substituted the pinned base after restart")
	}
	f.statuses(t, "running", "blocked")
}
