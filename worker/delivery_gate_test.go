package worker

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/delivery"
	"forge.local/worker/tasksqlite"
)

type testGate struct {
	id    string
	check func(context.Context, [4]string) ([]st.Receipt, error)
}

func (g testGate) Identity() string { return g.id }
func (g testGate) Check(ctx context.Context, project, task, attempt, sha string) ([]st.Receipt, error) {
	return g.check(ctx, [4]string{project, task, attempt, sha})
}

type deliveryFixture struct {
	w             *Worker
	cfg           config.Config
	remote        *lostReply
	parent, child ts.Key
}

func (f *deliveryFixture) open(t *testing.T, gate DeliveryGate) *attempt {
	t.Helper()
	if f.w != nil {
		f.w.Close()
		f.w = nil
	}
	w, err := Open(t.Context(), f.cfg, Ports{Tasks: f.remote, Delivery: gate})
	must(t, err)
	f.w = w
	if len(w.durable.Attempts) != 1 {
		t.Fatal("expected one attempt", len(w.durable.Attempts))
	}
	return w.durable.Attempts[0]
}

func (f *deliveryFixture) until(t *testing.T, stage string) *attempt {
	t.Helper()
	a := f.w.durable.Attempts[0]
	deadline := time.Now().Add(10 * time.Second)
	if a.Stage == "running" {
		deadline = a.Due
	}
	previous := a.Stage
	hadJob := false
	for a.Stage != stage {
		// An interrupted pre-delivery attempt cannot reach delivering on its
		// own. Capture the failed transition before later polls obscure it.
		if stage == "delivering" && a.Stage == "interrupted" && a.Git.PreliminaryID == "" {
			t.Fatalf("waiting for delivering, got %s -> interrupted: status=%s jobBeforePoll=%t stop=%q result=%q processReadback=%s",
				previous, a.Status, hadJob, a.Git.Progress.Stop, a.Git.Result.Reason, f.processReadback(t, a))
		}
		if time.Now().After(deadline) {
			t.Fatalf("waiting for %s, got %s (%s, %s)", stage, a.Stage, a.Status, a.Git.Result.Reason)
		}
		previous, hadJob = a.Stage, f.w.supervisor.jobs[a.Claim.AttemptID] != nil
		must(t, f.w.tick(t.Context()))
		time.Sleep(5 * time.Millisecond)
	}
	return a
}

// This is a new observation, never evidence to override the original stop
// decision. Do not log group IDs, guard tokens, workspace paths or task data.
func (f *deliveryFixture) processReadback(t *testing.T, a *attempt) string {
	t.Helper()
	var pgid int
	err := f.w.state.QueryRowContext(t.Context(), "SELECT pgid FROM process_group WHERE attempt=?", a.Claim.AttemptID).Scan(&pgid)
	switch {
	case err == sql.ErrNoRows:
		return "missing-journal"
	case err != nil:
		return "unreadable-journal"
	case a.Git.Guard == nil:
		return "missing-guard"
	case !a.Git.Guard.Idle(a.Workspace, pgid):
		return "unconfirmed"
	default:
		return "idle"
	}
}

func (f *deliveryFixture) statuses(t *testing.T, parent, child string) {
	t.Helper()
	for key, status := range map[ts.Key]string{f.parent: parent, f.child: child} {
		task, err := f.remote.Get(t.Context(), key)
		must(t, err)
		if task.Status != status {
			t.Fatalf("task %v: got %s, want %s", key, task.Status, status)
		}
	}
}

// Real local Git, runner, SQLite authority, history and blob store. Only the
// independent delivery reader and loss of the Finish reply are simulated.
func queuedDelivery(t *testing.T) (*deliveryFixture, string) {
	t.Helper()
	ctx, dir := t.Context(), t.TempDir()
	repo := filepath.Join(dir, "repo")
	must(t, os.Mkdir(repo, 0700))
	git := func(args ...string) string {
		cmd := exec.CommandContext(ctx, "/usr/bin/git", args...)
		cmd.Dir, cmd.Env = repo, []string{"HOME=" + dir, "GIT_CONFIG_NOSYSTEM=1", "PATH=/usr/bin:/bin"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--template=")
	git("-c", "user.name=fixture", "-c", "user.email=test@invalid", "commit", "--allow-empty", "-m", "base")
	path := filepath.Join(dir, "worker.yaml")
	must(t, config.Init(path))
	b, err := os.ReadFile(path)
	must(t, err)
	must(t, os.WriteFile(path, []byte(strings.Replace(string(b), "modules: []", "modules: [{id: contractor, enabled: true, configFile: contractor.yaml}]", 1)), 0600))
	profile := `version: 1
projectId: site
repository: ./repo
commit: "%s"
isolation: trusted
timeoutMs: 90000
paths: [answer.txt]
argv: [/usr/bin/tee, -a, answer.txt]
verifyArgv: [/usr/bin/grep, ACCEPT, answer.txt]
envAllow: []
`
	must(t, os.WriteFile(filepath.Join(dir, "contractor.yaml"), []byte(fmt.Sprintf(profile, git("rev-parse", "HEAD"))), 0600))
	cfg, err := config.Load(path)
	must(t, err)
	db, err := tasksqlite.Open(filepath.Join(dir, "tasks"))
	must(t, err)
	t.Cleanup(func() { db.Close() })
	write := func(key string) ts.Write { return ts.Write{ActorID: "owner", IdempotencyKey: key} }
	_, err = db.RegisterProject(ctx, write("p"), "site", repo)
	must(t, err)
	a, err := db.Create(ctx, write("a"), "site", ts.Fields{Title: "ACCEPT"})
	must(t, err)
	bTask, err := db.Create(ctx, write("b"), "site", ts.Fields{Title: "next", DependsOn: []string{a.TaskID}})
	must(t, err)
	_, err = db.Enqueue(ctx, write("qb"), bTask.Key, 1)
	must(t, err)
	_, err = db.Enqueue(ctx, write("qa"), a.Key, 1)
	must(t, err)
	f := &deliveryFixture{cfg: cfg, remote: &lostReply{TaskService: db.ForWorker("home")}, parent: a.Key, child: bTask.Key}
	t.Cleanup(func() {
		if f.w != nil {
			f.w.Close()
		}
	})
	return f, repo
}

func pendingDelivery(t *testing.T, gate testGate) *deliveryFixture {
	t.Helper()
	f, _ := queuedDelivery(t)
	start := f.open(t, gate)
	if start.Stage != "running" || start.Git.DeliveryID != gate.id {
		t.Fatal("delivery profile was not pinned before launch")
	}
	_, err := f.w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
	must(t, err)
	f.until(t, "delivering")
	f.statuses(t, "running", "blocked")
	return f
}

func TestDeliveryRestartAndLostFinish(t *testing.T) {
	ctx := t.Context()
	calls := make(chan [4]string, 2)
	first := true
	gate := testGate{"delivery-v1", func(ctx context.Context, key [4]string) ([]st.Receipt, error) {
		calls <- key
		if first {
			first = false
			return nil, nil
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	f := pendingDelivery(t, gate)
	a := f.w.durable.Attempts[0]
	pre, err := f.w.ports.Reports.Get(ctx, "site", a.ReportID)
	must(t, err)
	if a.Status != "delivering" || pre.Verification != "passed" || len(pre.Receipts) != 2 || len(pre.Artifacts) != 1 || f.w.Status().Reserved != 1 || f.w.Status().Active != 0 {
		t.Fatal("invalid preliminary report", pre)
	}
	obj := pre.Artifacts[0]
	got, err := f.w.Local(ctx, Request{Version: 1, WorkerID: "home", Op: "artifact get", Args: []string{obj.ArtifactID}})
	must(t, err)
	if got.(File).Meta != obj || fmt.Sprintf("%x", sha256.Sum256(got.(File).Data)) != pre.PackageID {
		t.Fatal("downloaded different package")
	}
	must(t, f.w.tick(ctx))
	want := [4]string{"site", f.parent.TaskID, a.Claim.AttemptID, pre.PackageID}
	for range 2 {
		select {
		case got := <-calls:
			if got != want {
				t.Fatal("unexpected gate identity", got)
			}
		case <-time.After(4 * time.Second):
			t.Fatal("missing confirmation check")
		}
	}
	must(t, f.w.tick(ctx))
	frames, err := f.w.Snapshot(ctx)
	must(t, err)
	if frames[len(frames)-1].Value.(Object)["reportId"] != pre.ReportID || f.remote.calls != 0 {
		t.Fatal("preliminary report missing or premature Finish")
	}
	f.statuses(t, "running", "blocked")
	proof := []st.Receipt{{OperationID: "one", Kind: "branch", Status: "confirmed"}, {OperationID: "two", Kind: "release", Status: "confirmed", Evidence: "read back"}}
	gate.check = func(_ context.Context, key [4]string) ([]st.Receipt, error) {
		if key != want {
			return nil, ts.ErrConflict
		}
		return proof, nil
	}
	restarted := f.open(t, gate)
	if restarted.Due != a.Due || restarted.Workspace != a.Workspace || restarted.ReportID != pre.ReportID || !f.w.Status().Paused {
		t.Fatal("lost original reservation")
	}
	f.until(t, "confirmed")
	// Simulate restart between receipt checkpoint and immutable final report.
	gate.check = nil
	f.open(t, gate)
	final := f.until(t, "finishing")
	if f.remote.calls != 1 || final.Status != "unknown" || final.ReportID == pre.ReportID {
		t.Fatal("missing uncertain Finish")
	}
	f.statuses(t, "done", "queued")
	final.NextCheck = time.Time{}
	must(t, f.w.save())
	closed := f.open(t, gate)
	if closed.Status != "completed" || f.remote.calls != 1 || f.w.Status().Reserved != 0 || !f.w.Status().Paused {
		t.Fatal("Finish or execution replayed")
	}
	after, err := f.w.ports.Reports.Get(ctx, "site", pre.ReportID)
	must(t, err)
	if !reflect.DeepEqual(after, pre) {
		t.Fatal("mutated preliminary report")
	}
	_, err = f.w.Local(ctx, Request{Version: 1, WorkerID: "home", Op: "report show", Args: []string{pre.ReportID}})
	must(t, err)
	report, err := f.w.ports.Reports.Get(ctx, "site", closed.ReportID)
	must(t, err)
	if report.PackageID != pre.PackageID || !slices.Equal(report.Artifacts, pre.Artifacts) || !slices.Equal(report.Receipts, append(pre.Receipts, proof...)) {
		t.Fatal("wrong final evidence", report)
	}
	res, err := f.remote.Lookup(ctx, f.parent, a.Claim.Generation, a.Claim.AttemptID)
	must(t, err)
	if res.Outcome == nil || res.Outcome.ReportID != report.ReportID {
		t.Fatal("wrong Finish report")
	}
}

func TestDeliveryWaitRenewsAndStopsWithinBudget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := ts.Grant{Claim: ts.Claim{WorkerID: "home", AttemptID: "one", Generation: 1}, Fence: "bound", ValidUntil: time.Now().Add(14 * time.Second)}
		port := &leasePort{reply: func(int) (ts.Resolution, error) {
			next := g
			next.ValidUntil = next.ValidUntil.Add(time.Minute)
			return ts.Resolution{Status: "active", Grant: &next}, nil
		}}
		gate := testGate{"v1", func(ctx context.Context, _ [4]string) ([]st.Receipt, error) {
			<-ctx.Done()
			return []st.Receipt{{OperationID: "late", Kind: "branch", Status: "confirmed"}}, nil
		}}
		w := &Worker{ports: Ports{Delivery: gate}, provisioner: Provisioner{execution: port}}
		s := Supervisor{deliveries: make(map[string]*deliveryWait)}
		a := &attempt{Due: time.Now().Add(9 * time.Second), Git: &gitJob{DeliveryID: gate.id}}
		s.startDelivery(w, a, g, gate)
		if got := <-s.deliveries[g.AttemptID].done; got != nil || time.Now() != a.Due || len(port.writes) != 1 || port.read != 1 {
			t.Fatal("late success or missed renewal", got, port.writes, port.read, time.Now(), a.Due)
		}
	})
}

func TestDeliveryRefusesUnconfirmedOrChangedProfile(t *testing.T) {
	gate := testGate{id: "original"}
	f := pendingDelivery(t, gate)
	// Exercise recovery from the same immutable patch and pre-check checkpoint.
	// None of these cases is allowed to change the authority or the workspace.
	pending := *f.w.durable.Attempts[0]
	for _, mode := range []string{"error", "partial", "disabled", "changed", "expired"} {
		t.Run(mode, func(t *testing.T) {
			a := pending
			f.w.durable.Attempts[0] = &a
			var next DeliveryGate = gate
			switch mode {
			case "error", "partial":
				next = testGate{gate.id, func(context.Context, [4]string) ([]st.Receipt, error) {
					proof := []st.Receipt{{OperationID: "one", Kind: "merge", Status: "confirmed"}}
					if mode == "error" {
						return proof, ts.ErrUnknown
					}
					return append(proof, st.Receipt{OperationID: "two", Kind: "release", Status: "unknown"}), nil
				}}
			case "disabled":
				next = nil
			case "changed":
				next = testGate{id: "replacement"}
			case "expired":
				a.Due = time.Now().Add(-time.Second)
			}
			must(t, f.w.save())
			f.open(t, next)
			f.until(t, "interrupted")
			stopped := f.open(t, gate)
			if stopped.Status != "unknown" || stopped.Stage != "interrupted" || stopped.ReportID != a.ReportID || f.remote.calls != 0 || len(f.w.supervisor.jobs) != 0 || len(f.w.supervisor.deliveries) != 0 {
				t.Fatal("unsafe resume", stopped.Status, stopped.Stage)
			}
			if _, err := os.Stat(a.Workspace); err != nil {
				t.Fatal("workspace was removed", err)
			}
			f.statuses(t, "running", "blocked")
		})
	}
}

func TestDeliveryRechecksOwnershipAfterConfirmation(t *testing.T) {
	gate := testGate{"v1", func(context.Context, [4]string) ([]st.Receipt, error) {
		return []st.Receipt{{OperationID: "one", Kind: "merge", Status: "confirmed"}}, nil
	}}
	f := pendingDelivery(t, gate)
	a := f.until(t, "confirmed")
	current, err := f.remote.Lookup(t.Context(), a.Claim.Key, a.Claim.Generation, a.Claim.AttemptID)
	must(t, err)
	for _, mode := range []string{"owner", "generation", "fence"} {
		grant := *current.Grant
		switch mode {
		case "owner":
			grant.WorkerID = "another"
		case "generation":
			grant.Generation++
		case "fence":
			grant.Fence = "another"
		}
		f.w.provisioner.execution = &leasePort{Execution: f.remote, reply: func(int) (ts.Resolution, error) {
			return ts.Resolution{Status: "active", Grant: &grant}, nil
		}}
		a.NextCheck = time.Time{}
		must(t, f.w.tick(t.Context()))
		if a.Status != "unknown" || a.ReportID != a.Git.PreliminaryID || f.remote.calls != 0 {
			t.Fatal("accepted changed " + mode)
		}
		f.statuses(t, "running", "blocked")
	}
}

func TestDeliveryLookupRecovery(t *testing.T) {
	for _, mode := range []string{"transient", "revoked", "permanent", "unknown", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				g := ts.Grant{Claim: ts.Claim{WorkerID: "home", AttemptID: "one", Generation: 1}, Fence: "bound", ValidUntil: start.Add(time.Minute)}
				port := &leasePort{reply: func(n int) (ts.Resolution, error) {
					if mode == "unknown" {
						return ts.Resolution{Status: "unknown"}, nil
					}
					if n == 1 || mode == "permanent" || mode == "timeout" {
						return ts.Resolution{}, ts.ErrUnavailable
					}
					next := g
					if mode == "revoked" {
						next.Fence = "new"
					}
					return ts.Resolution{Status: "active", Grant: &next}, nil
				}}
				checks := 0
				gate := testGate{"v1", func(context.Context, [4]string) ([]st.Receipt, error) {
					checks++
					if checks == 1 {
						return nil, nil
					}
					return []st.Receipt{{OperationID: "one", Kind: "branch", Status: "confirmed"}}, nil
				}}
				limit := 5 * time.Second
				if mode == "timeout" {
					limit = 1100 * time.Millisecond
				}
				ctx, cancel := context.WithTimeout(t.Context(), limit)
				defer cancel()
				got := checkDelivery(ctx, port, g, gate, "v1", "digest")
				wantReads := map[string]int{"transient": 2, "revoked": 2, "permanent": 3, "unknown": 1, "timeout": 1}[mode]
				if (got != nil) != (mode == "transient") || port.read != wantReads || len(port.writes) != 0 || time.Since(start) > limit || (mode != "transient" && checks != 1) {
					t.Fatalf("got %v after %v, reads=%d checks=%d", got, time.Since(start), port.read, checks)
				}
			})
		})
	}
}

func (f *deliveryFixture) waitVerifiedBeforePoll(t *testing.T, a *attempt) {
	t.Helper()
	job := f.w.supervisor.jobs[a.Claim.AttemptID]
	if job == nil {
		t.Fatal("missing process")
	}
	// Leave the completed result in the process channel for the supervisor.
	select {
	case result := <-job.done:
		if result.Reason != "passed" {
			t.Fatal(result.Reason)
		}
		job.done <- result
	case <-time.After(10 * time.Second):
		t.Fatal("no contractor result")
	}
}

func TestStopRetainsVerifiedResultBeforePoll(t *testing.T) {
	f, _ := queuedDelivery(t)
	gate := testGate{id: "original"}
	a := f.open(t, gate)
	f.waitVerifiedBeforePoll(t, a)
	_, err := f.w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
	must(t, err)
	b := f.open(t, gate)
	if b.Claim != a.Claim || b.Stage != "delivering" || b.Git.Result.SHA256 == "" || len(f.w.supervisor.jobs) != 0 || !f.w.Status().Paused || f.remote.calls != 0 {
		t.Fatal("lost verified result or replayed after stop", b.Stage)
	}
	f.statuses(t, "running", "blocked")
}

func TestDeliveryInterruptedBeforeReviewWithoutProcessEvidence(t *testing.T) {
	f, gate := newChain(t)
	a := f.open(t, gate)
	f.waitVerifiedBeforePoll(t, a)
	// Model a missing process journal in the isolated worker database after
	// successful verification but before the supervisor accepts the result.
	if got := f.processReadback(t, a); got != "idle" {
		t.Fatal("unexpected initial process evidence", got)
	}
	_, err := f.w.state.Exec("DELETE FROM process_group WHERE attempt=?", a.Claim.AttemptID)
	must(t, err)
	must(t, f.w.tick(t.Context()))
	for i := 0; i < 2; i++ {
		if i == 1 {
			a = f.open(t, gate)
		}
		if a.Stage != "interrupted" || a.Status != "unknown" || a.Git.Progress.Stop != "process" ||
			a.Git.Result.Reason != "" || a.Git.PreliminaryID != "" || a.ReportID != "" ||
			f.processReadback(t, a) != "missing-journal" || f.w.Status().Reserved != 1 ||
			len(f.w.supervisor.jobs) != 0 || f.remote.calls != 0 {
			t.Fatal("unconfirmed stop must block review, publication and relaunch")
		}
		f.statuses(t, "running", "blocked")
	}
}

func TestClosedReviewFailsWithoutPublication(t *testing.T) {
	for _, mode := range []string{"active", "expired"} {
		t.Run(mode, func(t *testing.T) {

			ctx := t.Context()
			f, branch := newChain(t)
			p := delivery.Profile{Version: 1, ProjectID: "site", Reviewer: "qa", Publisher: "ops", Chain: &delivery.ChainPolicy{BaseCommit: branch.initial}, Steps: []delivery.Step{{Kind: "merge", Ref: "work", Target: branch.repo}}}
			s := delivery.Service{StateDir: filepath.Join(t.TempDir(), "state")}
			gate, err := delivery.NewGate(s.StateDir, p)
			must(t, err)
			a := f.open(t, gate)
			f.until(t, "delivering")
			c, g := a.Claim, a.Git
			plan, err := p.ForVerified(c.AttemptID, g.Commit, g.Result.Tree)
			must(t, err)
			review := delivery.AcceptanceOrder{Order: delivery.Order{ID: c.AttemptID, ProjectID: c.ProjectID, Owner: p.Reviewer, SHA256: g.Result.SHA256, ExpiresAt: a.Due}, TaskID: c.TaskID, AttemptID: c.AttemptID}
			_, err = s.Review(plan, review, p.Reviewer, filepath.Join(a.Workspace, "result.patch"), true, "verified")
			must(t, err)
			event := delivery.ReviewClosure{OrderID: delivery.OfficeReviewID(c.AttemptID), Actor: "coder", State: "rejected", At: time.Now().UTC()}
			_, err = s.CloseReview(p, review, event)
			must(t, err)
			f.open(t, gate)
			interrupted := f.until(t, "interrupted")
			var port *expiredReviewPort
			if mode == "expired" {
				lookup, err := f.remote.Lookup(ctx, c.Key, c.Generation, c.AttemptID)
				must(t, err)
				port = &expiredReviewPort{Execution: f.remote, grant: *lookup.Grant}
				f.w.provisioner.execution = port
				wait := &deliveryWait{done: make(chan []st.Receipt, 1), cancel: func() {}}
				f.w.supervisor.deliveries[c.AttemptID] = wait
				must(t, f.w.tick(ctx))
				if interrupted.Stage != "interrupted" {
					t.Fatal("closed while renewal was in flight")
				}
				wait.done <- nil
			}
			savedFence := interrupted.Git.Fence
			interrupted.Git.Fence = "foreign"
			must(t, f.w.tick(ctx))
			f.statuses(t, "running", "blocked")
			if interrupted.Stage != "interrupted" || f.remote.calls != 0 {
				t.Fatal("failed a foreign attempt")
			}
			interrupted.Git.Fence = savedFence
			interrupted.NextCheck = time.Time{}
			must(t, f.w.save())
			if mode == "active" {
				f.open(t, gate)
			}
			pending := f.until(t, "closing-review")
			final, err := f.w.ports.Reports.Get(ctx, c.ProjectID, "final-"+c.AttemptID)
			must(t, err)
			if final.Verification != "blocked" || len(final.Receipts) != 3 || final.Receipts[2].OperationID != event.OrderID || final.Receipts[2].Status != "failed" {
				t.Fatal(final)
			}
			must(t, f.w.tick(ctx))
			if f.remote.calls != 1 || mode == "expired" && port.writes != 1 {
				t.Fatal("missing Finish")
			}
			pending.NextCheck = time.Time{}
			must(t, f.w.save())
			f.open(t, gate)
			f.until(t, "closed")
			f.statuses(t, "failed", "blocked")
			if f.remote.calls != 1 || f.w.Status().Reserved != 0 || chainGit(t, branch.repo, "rev-parse", "work") != branch.initial {
				t.Fatal("replayed Finish, held slot or moved branch")
			}
		})
	}
}

// An unknown result by itself cannot authorize cleanup. This port exposes
// proof only for the expired grant, then loses the failed-only write reply.
type expiredReviewPort struct {
	ts.Execution
	grant  ts.Grant
	writes int
}

func (p *expiredReviewPort) Lookup(ctx context.Context, key ts.Key, generation uint64, attempt string) (ts.Resolution, error) {
	r, err := p.Execution.Lookup(ctx, key, generation, attempt)
	if err == nil && r.Status == "active" {
		return ts.Resolution{Status: "unknown"}, nil
	}
	return r, err
}
func (p *expiredReviewPort) InterruptedOutcome(ctx context.Context, c ts.Claim, fence string) (*ts.Outcome, error) {
	if p.grant.Claim != c || p.grant.Fence != fence {
		return nil, ts.ErrState
	}
	r, err := p.Execution.Lookup(ctx, c.Key, c.Generation, c.AttemptID)
	return r.Outcome, err
}
func (p *expiredReviewPort) FailInterrupted(ctx context.Context, w ts.Write, c ts.Claim, fence string) (ts.Task, error) {
	if p.grant.Claim != c || p.grant.Fence != fence {
		return ts.Task{}, ts.ErrState
	}
	p.writes++
	return p.Execution.Finish(ctx, w, p.grant, ts.Outcome{Status: "failed", ReportID: w.IdempotencyKey})
}
