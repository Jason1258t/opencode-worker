package worker

import (
	"context"
	"reflect"
	"time"

	st "forge.local/contracts/storage/v1"
	t "forge.local/contracts/taskservice/v1"
)

// DeliveryCandidate describes one verified patch in a local snapshot.
// The recipient must reconcile the original attempt before taking action.
type DeliveryCandidate struct {
	ProjectID  string    `json:"projectId"`
	TaskID     string    `json:"taskId"`
	AttemptID  string    `json:"attemptId"`
	SHA256     string    `json:"sha256"`
	ArtifactID string    `json:"artifactId"`
	ProfileID  string    `json:"profileId"`
	BaseCommit string    `json:"baseCommit"`
	Tree       string    `json:"tree"`
	DeliveryID string    `json:"deliveryId"`
	Due        time.Time `json:"due"`
}

// Only the public candidate crosses the socket. Keep the private proof for
// comparison with both TaskService and the live checkpoint after I/O.
type deliveryRead struct {
	candidate DeliveryCandidate
	claim     t.Claim
	fence     string
	report    st.Report
	baseID    string
}

// Called with w.mu held. Never consume a result intended for pollDelivery.
func (w *Worker) deliveryRead(a *attempt, project string, binding projectBinding) (deliveryRead, bool) {
	c, g := a.Claim, a.Git
	if c.ProjectID != project || c.WorkerID != w.cfg.Worker.ID || a.Stage != "delivering" ||
		a.Status != "delivering" || a.Cancel || !a.requiresDelivery() || !binding.matches(a) ||
		!g.matchesBase(binding.contractor.Commit) || g.Fence == "" || g.Result.Reason != "passed" ||
		!gitOID.MatchString(g.Result.Tree) ||
		g.Result.SHA256 == "" || g.Result.Size <= 0 || !time.Now().Before(a.Due) ||
		a.ReportID == "" || a.ReportID != g.PreliminaryID || a.ReportID != a.Outcome.ReportID || len(g.Receipts) != 0 {
		return deliveryRead{}, false
	}
	if wait := w.supervisor.deliveries[c.AttemptID]; wait != nil && len(wait.done) != 0 {
		return deliveryRead{}, false
	}
	report := a.gitReport()
	return deliveryRead{
		claim: c, fence: g.Fence, report: report, baseID: g.BaseID,
		candidate: DeliveryCandidate{
			ProjectID: project, TaskID: c.TaskID, AttemptID: c.AttemptID,
			SHA256: report.PackageID, ArtifactID: report.Artifacts[0].ArtifactID,
			ProfileID: g.ProfileID, BaseCommit: g.Commit, Tree: g.Result.Tree, DeliveryID: g.DeliveryID, Due: a.Due,
		},
	}, true
}

func (w *Worker) pendingDeliveries(ctx context.Context, project string) ([]DeliveryCandidate, error) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	w.mu.Lock()
	if w.fault != nil || w.stopping {
		w.mu.Unlock()
		return nil, t.ErrUnavailable
	}
	binding, ok := w.project(ctx, project)
	if !ok || binding.gate == nil {
		w.mu.Unlock()
		return nil, ErrForbidden
	}
	reads := make(map[*attempt]deliveryRead)
	for _, a := range w.durable.Attempts {
		if read, ok := w.deliveryRead(a, project, binding); ok {
			reads[a] = read
		}
	}
	w.mu.Unlock()

	// Remote storage and delivery inspection must not stall the supervisor.
	valid := make(map[*attempt]time.Time)
	for a, read := range reads {
		c := read.claim
		report, err := w.ports.Reports.Get(ctx, project, read.report.ReportID)
		if err != nil {
			return nil, t.ErrUnavailable
		}
		if !reflect.DeepEqual(report, read.report) {
			continue
		}
		object, err := w.ports.Blobs.Stat(ctx, project, read.candidate.ArtifactID)
		if err != nil {
			return nil, t.ErrUnavailable
		}
		if object != report.Artifacts[0] {
			continue
		}
		card, err := w.ports.Tasks.Get(ctx, c.Key)
		if err != nil {
			return nil, t.ErrUnavailable
		}
		if card.Key != c.Key || card.Generation != c.Generation || card.Status != "running" || card.Revision != c.ExpectedRevision+1 {
			continue
		}
		r, err := w.provisioner.execution.Lookup(ctx, c.Key, c.Generation, c.AttemptID)
		if err != nil {
			return nil, t.ErrUnavailable
		}
		if r.Status != "active" || r.Outcome != nil || r.Grant == nil || r.Grant.Claim != c || r.Grant.Fence != read.fence ||
			!r.Grant.ValidUntil.After(time.Now()) || !time.Now().Before(read.candidate.Due) {
			continue
		}
		// Delivery may already be confirmed before the supervisor polls it.
		receipts, err := binding.gate.Check(ctx, project, c.TaskID, c.AttemptID, object.SHA256)
		if err != nil || receipts != nil {
			continue
		}
		if read.baseID != "" {
			base, ok := chainProfile(ctx, binding.gate, *binding.contractor, c.AttemptID)
			if !ok || base.Commit != read.candidate.BaseCommit || base.Digest() != read.baseID {
				continue
			}
		}
		valid[a] = r.Grant.ValidUntil
	}

	w.mu.Lock()
	defer w.mu.Unlock()
	if ctx.Err() != nil || w.fault != nil || w.stopping {
		return nil, t.ErrUnavailable
	}
	binding, ok = w.project(ctx, project)
	if !ok || binding.gate == nil {
		return nil, ErrForbidden
	}
	out := []DeliveryCandidate{}
	for _, a := range w.durable.Attempts {
		if !valid[a].After(time.Now()) {
			continue
		}
		if current, ok := w.deliveryRead(a, project, binding); ok && reflect.DeepEqual(current, reads[a]) {
			out = append(out, current.candidate)
		}
	}
	return out, nil
}
