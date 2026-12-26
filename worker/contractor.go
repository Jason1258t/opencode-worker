package worker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	st "forge.local/contracts/storage/v1"
)

// The synthetic input is a copy of the public job identity only. Titles,
// repository files, environment and private grants never enter the package.
func (a *attempt) manifest() []byte {
	data, _ := json.Marshal(struct {
		Demo                         bool
		ProjectID, TaskID, AttemptID string
		Revision                     uint64
	}{true, a.Claim.ProjectID, a.Claim.TaskID, a.Claim.AttemptID, a.Claim.ExpectedRevision})
	return data
}
func (a *attempt) record(ctx context.Context, w *Worker, complete bool) error {
	if a.Git != nil {
		return a.recordContractor(ctx, w, complete)
	}
	c := a.Claim
	event := st.Event{WorkerID: c.WorkerID, ProjectID: c.ProjectID, AttemptID: c.AttemptID, EventID: "start", At: a.Started, Kind: "status", Text: "DEMO: preparing a synthetic package"}
	phase := "streaming"
	rev := uint64(1)
	if complete {
		event.EventID = "end"
		event.At = a.Ended
		event.Text = "DEMO: " + a.Outcome.Status
		phase = "complete"
		rev = 2
		if a.Outcome.Status != "done" {
			phase = "failed"
		}
	}
	if e := w.ports.Logs.Append(ctx, event); e != nil {
		return e
	}
	event.EventID = "message"
	event.Kind = "message"
	return w.ports.Sessions.Upsert(ctx, st.Line{Event: event, SessionID: a.sessionID(), Agent: "demo", Phase: phase, Position: 1, Revision: rev})
}
func (a *attempt) sessionID() string { return "s" + a.Claim.AttemptID }
func (a *attempt) allocate(w *Worker) error {
	c := a.Claim
	dir, e := os.MkdirTemp(w.cfg.Worker.DataDir, "work-"+c.AttemptID+"-")
	if e != nil {
		return e
	}
	a.Workspace = dir
	if a.Git != nil {
		return nil
	}
	if e = os.WriteFile(filepath.Join(dir, "fixture.json"), a.manifest(), 0600); e != nil {
		return e
	}
	return nil
}
func (a *attempt) prepare(ctx context.Context, w *Worker) error {
	c := a.Claim
	session, tail, e := w.ports.Sessions.Tail(ctx, c.ProjectID, a.sessionID(), 1)
	switch {
	case os.IsNotExist(e):
		resumable := false
		if e = w.ports.Sessions.Register(ctx, st.Session{ProjectID: c.ProjectID, WorkerID: c.WorkerID, AttemptID: c.AttemptID, SessionID: a.sessionID(), Resumable: &resumable}); e != nil {
			return e
		}
	case e != nil:
		return e
	case session.WorkerID != c.WorkerID || session.AttemptID != c.AttemptID || session.ProjectID != c.ProjectID || session.SessionID != a.sessionID():
		return ErrForbidden
	case a.Git != nil && len(tail) != 0:
		// A lost Upsert acknowledgement can leave a complete initial
		// record. Only the exact initial line permits moving past it.
		line := tail[len(tail)-1]
		if line == a.contractorLine(false) {
			return nil
		}
		// A pre-upgrade registration used position 1.
		if line.EventID != "message" || line.Position != 1 || line.Revision != 1 || line.Phase != "streaming" || line.AttemptID != c.AttemptID || line.WorkerID != c.WorkerID || line.ProjectID != c.ProjectID || line.SessionID != a.sessionID() {
			return ErrForbidden
		}
	}
	return a.record(ctx, w, false)
}
func (a *attempt) publish(ctx context.Context, w *Worker) error {
	c := a.Claim
	data, e := os.ReadFile(filepath.Join(a.Workspace, "fixture.json"))
	if e != nil {
		return e
	}
	if !bytes.Equal(data, a.manifest()) {
		return fmt.Errorf("demo workspace changed")
	}
	o := st.Object{ProjectID: c.ProjectID, ArtifactID: "b" + c.AttemptID, SHA256: fmt.Sprintf("%x", sha256.Sum256(data)), SizeBytes: int64(len(data))}
	// Immutable ID makes repeated PutIfAbsent safe. Always verify by readback.
	actual, e := w.ports.Blobs.Stat(ctx, o.ProjectID, o.ArtifactID)
	if os.IsNotExist(e) {
		putErr := w.ports.Blobs.PutIfAbsent(ctx, o, bytes.NewReader(data))
		actual, e = w.ports.Blobs.Stat(ctx, o.ProjectID, o.ArtifactID)
		if e != nil && putErr != nil {
			return putErr
		}
	}
	if e != nil {
		return e
	}
	if actual != o {
		return fmt.Errorf("package mismatch")
	}
	if e = a.record(ctx, w, true); e != nil {
		return e
	}
	verification := "passed"
	if a.Outcome.Status == "failed" {
		verification = "failed"
	} else if a.Cancel {
		verification = "blocked"
	}
	receipts := []st.Receipt{{OperationID: "store-" + c.AttemptID, Kind: "other", Status: "confirmed", Evidence: "local SHA-256 " + o.SHA256}}
	if a.UnknownDelivery {
		receipts = append(receipts, st.Receipt{OperationID: "demo-" + c.AttemptID, Kind: "branch", Status: "unknown", Evidence: "Simulated lost reply. No Git operation."})
	}
	return w.ports.Reports.Save(ctx, st.Report{ProjectID: c.ProjectID, AttemptID: c.AttemptID, ReportID: a.Outcome.ReportID, PackageID: o.SHA256, Summary: "DEMO: " + a.Outcome.Status + ". Synthetic manifest only. Project criteria were not evaluated.", Verification: verification, Receipts: receipts, Artifacts: []st.Object{o}})
}
func (a *attempt) cleanup() {
	// Never recursively delete a workspace, or remove unexpected changes.
	path := filepath.Join(a.Workspace, "fixture.json")
	data, e := os.ReadFile(path)
	if e == nil && bytes.Equal(data, a.manifest()) && os.Remove(path) == nil {
		os.Remove(a.Workspace)
	}
}
