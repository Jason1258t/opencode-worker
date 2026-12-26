package worker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	st "forge.local/contracts/storage/v1"
	t "forge.local/contracts/taskservice/v1"
	"forge.local/worker/internal/runner"
)

// Only the immutable profile identity is checkpointed. Credentials, task
// contents and command arguments are never copied into the execution log.
type gitJob struct {
	Guard                               *runner.Guard      `json:",omitempty"`
	Progress                            contractorProgress `json:",omitzero"`
	ProfileID, Commit, Isolation, Fence string
	Result                              runner.Result
	DeliveryID, PreliminaryID           string
	Chain                               bool
	BaseID                              string
	Receipts                            []st.Receipt
}

type process struct {
	progress chan observation
	cancel   context.CancelFunc
	done     chan runner.Result
}

func (s *Supervisor) launch(ctx context.Context, w *Worker, a *attempt, grant t.Grant, p runner.Profile) error {
	binding, ok := a.binding(ctx, w)
	if !ok {
		return a.hold(w)
	}
	card, e := w.ports.Tasks.Get(ctx, a.Claim.Key)
	if e != nil || card.Key != a.Claim.Key || card.Status != "running" || card.Revision != a.Claim.ExpectedRevision+1 || card.Generation != a.Claim.Generation {
		return a.hold(w)
	}
	prompt := card.Fields.Title + "\n" + card.Fields.Description + "\n"
	for _, criterion := range card.Fields.Criteria {
		prompt += "- " + criterion + "\n"
	}
	// Persist the launch boundary first. Losing the process handle after this
	// point is never permission to start the same harness a second time.
	if grant.Fence == "" || time.Until(grant.ValidUntil) <= 5*time.Second || !time.Now().Before(a.Due) {
		return a.hold(w)
	}
	guard, e := runner.NewGuard(a.Workspace)
	if e != nil {
		return a.hold(w)
	}
	write := func(pgid int) error {
		_, err := w.state.Exec("INSERT OR REPLACE INTO process_group VALUES(?, ?)", grant.AttemptID, pgid)
		return err
	}
	if e = write(runner.Preparing); e != nil {
		guard.Remove(a.Workspace)
		return a.hold(w)
	}
	a.Git.Guard = guard
	a.Git.Fence = grant.Fence
	a.Stage = "running"
	a.Status = "running"
	if e = w.save(); e != nil {
		return e
	}
	op, cancel := context.WithDeadline(context.Background(), a.Due)
	op = runner.WithProcessJournal(op, a.Workspace, guard, write)
	job := &process{cancel: cancel, done: make(chan runner.Result, 1), progress: make(chan observation, runner.StageCount)}
	op = runner.WithProgress(op, job.observe)
	s.jobs[a.Claim.AttemptID] = job
	root := a.Workspace
	kept := make(chan bool, 1)
	exec := w.provisioner.execution
	go func() {
		ok := keepGrant(op, exec, grant)
		if !ok {
			cancel()
		}
		kept <- ok
	}()
	var confirm func(context.Context) bool
	if a.Git.Chain {
		original, gate, id := *binding.contractor, binding.gate, a.Git.DeliveryID
		confirm = func(ctx context.Context) bool {
			current, ok := chainProfile(ctx, gate, original, "")
			if !ok || gate.Identity() != id || current.Digest() != p.Digest() {
				return false
			}
			if s.projectsDir != "" {
				fresh, valid := w.project(ctx, original.ProjectID)
				return valid && fresh.contractor.Digest() == original.Digest() && fresh.gate != nil && fresh.gate.Identity() == id
			}
			return true
		}
	}
	limits := w.cfg.Worker.AttemptLimits
	go func() {
		result := runner.RunLimited(op, root, limits, func(ctx context.Context) runner.Result {
			if confirm != nil {
				return p.ExecuteChain(ctx, root, []byte(prompt), confirm)
			}
			return p.Execute(ctx, root, []byte(prompt))
		})
		cancel()
		if !<-kept {
			result.Reason = "lease_lost"
		}
		job.done <- result
	}()
	return nil
}

func (s *Supervisor) poll(w *Worker, a *attempt) error {
	job := s.jobs[a.Claim.AttemptID]
	if job == nil {
		return a.interrupt(w)
	}
	if a.Cancel {
		job.cancel()
	}
	select {
	case result := <-job.done:
		job.collect(&a.Git.Progress)
		delete(s.jobs, a.Claim.AttemptID)
		return a.saveResult(w, result)
	default:
		if job.collect(&a.Git.Progress) {
			// Publish observations now. The next ordinary checkpoint saves
			// them without adding synchronous disk I/O for each stage.
			w.revision++
		}
		return nil
	}
}

// Save the local result before any storage or delivery calls. The next
// advance still requires the same profile, live grant and fence.
func (a *attempt) saveResult(w *Worker, result runner.Result) error {
	if a.Git.Guard != nil {
		if _, err := a.stoppedProcess(context.Background(), w); err != nil {
			return a.interrupt(w)
		}
	}
	a.Git.Result = result
	a.Ended = time.Now().UTC()
	if result.Reason == "lease_lost" || result.Reason == "base_changed" {
		return a.interrupt(w)
	}
	a.Outcome = t.Outcome{Status: "failed", ReportID: "r" + a.Claim.AttemptID}
	if result.Reason == "passed" {
		a.Outcome.Status = "done"
	}
	if a.Cancel {
		a.Outcome.Status = "cancelled"
	}
	a.Stage = "verifying"
	a.Status = "verifying"
	if err := w.save(); err != nil {
		return err
	}
	if a.Git.Guard != nil {
		a.Git.Guard.Remove(a.Workspace)
	}
	return nil
}

// gitReport derives the immutable report from the checkpoint for both saving
// and validating the exact package offered to a local delivery reader.
func (a *attempt) gitReport() st.Report {
	r := a.Git.Result
	c := a.Claim
	report := st.Report{ProjectID: c.ProjectID, AttemptID: c.AttemptID, ReportID: a.Outcome.ReportID, Verification: "failed", Artifacts: []st.Object{}, Receipts: []st.Receipt{}}
	report.Summary = fmt.Sprintf("Git %s, task %s revision %d, isolation %s, result %s", a.Git.Commit, c.TaskID, c.ExpectedRevision, a.Git.Isolation, r.Reason)
	if a.Cancel {
		report.Verification = "blocked"
		report.Summary += " (cancelled)"
	}
	if r.SHA256 != "" {
		o := st.Object{ProjectID: c.ProjectID, ArtifactID: "patch-" + c.AttemptID, SHA256: r.SHA256, SizeBytes: r.Size}
		report.PackageID = r.SHA256
		report.Artifacts = append(report.Artifacts, o)
		report.Receipts = append(report.Receipts, st.Receipt{OperationID: "store-" + c.AttemptID, Kind: "other", Status: "confirmed", Evidence: "patch SHA-256 " + r.SHA256})
		verdict := "failed"
		if a.Outcome.Status == "done" {
			report.Verification = "passed"
			verdict = "confirmed"
		}
		report.Receipts = append(report.Receipts, st.Receipt{OperationID: "verify-" + c.AttemptID, Kind: "other", Status: verdict, Evidence: strings.Join([]string{"Git tree", r.Tree, "on", a.Git.Commit, "profile", a.Git.ProfileID, r.Reason}, " ")})
	}
	if len(a.Git.Receipts) > 0 {
		report.Receipts = append(report.Receipts, a.Git.Receipts...)
	}
	return report
}

func (a *attempt) publishGit(ctx context.Context, w *Worker) error {
	report := a.gitReport()
	for _, o := range report.Artifacts {
		actual, e := w.ports.Blobs.Stat(ctx, o.ProjectID, o.ArtifactID)
		if os.IsNotExist(e) {
			var data []byte
			data, e = os.ReadFile(filepath.Join(a.Workspace, "result.patch"))
			if e != nil || int64(len(data)) != o.SizeBytes || fmt.Sprintf("%x", sha256.Sum256(data)) != o.SHA256 {
				return t.ErrUnknown
			}
			// Read back even when the response to PutIfAbsent was lost.
			_ = w.ports.Blobs.PutIfAbsent(ctx, o, bytes.NewReader(data))
			actual, e = w.ports.Blobs.Stat(ctx, o.ProjectID, o.ArtifactID)
		}
		if e != nil || actual != o {
			return t.ErrUnknown
		}
	}
	if len(a.Git.Receipts) == 0 {
		if e := a.record(ctx, w, true); e != nil {
			return e
		}
	}
	return w.ports.Reports.Save(ctx, report)
}
