package worker

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	st "forge.local/contracts/storage/v1"
	t "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
)

type Request struct {
	Version                 int
	WorkerID, Op, Key, Root string
	Args                    []string
	Stopped, EffectsChecked bool
	Revision                uint64
	Fields                  t.Fields
}
type Object = map[string]any
type File struct {
	Meta st.Object
	Data []byte
}
type Frame struct {
	Type  string `json:"type"`
	Value any    `json:"value"`
}

func taskView(v t.Task) Object {
	return Object{"taskId": v.TaskID, "projectId": v.ProjectID, "revision": fmt.Sprint(v.Revision), "generation": v.Generation, "status": v.Status, "fields": Object{"title": v.Fields.Title, "description": v.Fields.Description, "criteria": append([]string{}, v.Fields.Criteria...), "dependsOn": append([]string{}, v.Fields.DependsOn...)}}
}
func (a *attempt) view() Object {
	sessions := []string{}
	if a.SessionID != "" {
		sessions = append(sessions, a.SessionID)
	}
	var report any
	if a.ReportID != "" {
		report = a.ReportID
	}
	c := a.Claim
	return Object{"attemptId": c.AttemptID, "taskId": c.TaskID, "projectId": c.ProjectID, "workerId": c.WorkerID, "taskRevision": fmt.Sprint(c.ExpectedRevision), "generation": c.Generation, "status": a.Status, "sessionIds": sessions, "reportId": report}
}
func (w *Worker) session(ctx context.Context, a *attempt) (Object, error) {
	s, tail, e := w.ports.Sessions.Tail(ctx, a.Claim.ProjectID, a.SessionID, 1001)
	if e != nil {
		return nil, e
	}
	if s.AttemptID != a.Claim.AttemptID || s.WorkerID != a.Claim.WorkerID {
		return nil, ErrForbidden
	}
	lines := []Object{}
	for _, l := range tail[max(0, len(tail)-1000):] {
		lines = append(lines, Object{"eventId": l.EventID, "position": fmt.Sprint(l.Position), "revision": fmt.Sprint(l.Revision), "at": l.At, "kind": l.Kind, "text": l.Text, "phase": l.Phase, "inputTokens": l.InputTokens, "outputTokens": l.OutputTokens})
	}
	return Object{"sessionId": s.SessionID, "attemptId": s.AttemptID, "resumable": s.Resumable, "lines": lines, "truncated": len(tail) > 1000}, nil
}
func (w *Worker) report(ctx context.Context, a *attempt, id string) (Object, error) {
	r, e := w.ports.Reports.Get(ctx, a.Claim.ProjectID, id)
	if e != nil {
		return nil, e
	}
	if r.ProjectID != a.Claim.ProjectID || r.ReportID != id || r.AttemptID != a.Claim.AttemptID {
		return nil, ErrForbidden
	}
	receipts := []Object{}
	artifacts := []Object{}
	for _, v := range r.Receipts {
		item := Object{"operationId": v.OperationID, "kind": v.Kind, "status": v.Status}
		if v.Evidence != "" {
			item["evidence"] = v.Evidence
		}
		receipts = append(receipts, item)
	}
	for _, v := range r.Artifacts {
		// This flag is a necessary condition, not authorization. Backend
		// independently checks permissions and Stat on its own store.
		obj, err := w.ports.Blobs.Stat(ctx, a.Claim.ProjectID, v.ArtifactID)
		available := err == nil && obj == v && v.ProjectID == a.Claim.ProjectID
		name := "fixture.json"
		if a.Git != nil {
			name = "result.patch"
		}
		artifacts = append(artifacts, Object{"artifactId": v.ArtifactID, "name": name, "sha256": v.SHA256, "sizeBytes": v.SizeBytes, "available": available})
	}
	var pkg any
	if r.PackageID != "" {
		pkg = r.PackageID
	}
	return Object{"reportId": r.ReportID, "attemptId": r.AttemptID, "packageId": pkg, "verification": r.Verification, "summary": r.Summary, "receipts": receipts, "artifacts": artifacts}, nil
}

// Snapshot returns only contract projections. It never includes tasks, private
// harness references, paths, command parameters or grant material.
func (w *Worker) Snapshot(ctx context.Context) ([]Frame, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	var frames []Frame
	for _, m := range w.cfg.Registry() {
		frames = append(frames, Frame{"module.upsert", m})
	}
	for _, a := range w.durable.Attempts {
		if a.Stage == "absent" || a.Stage == "claim" {
			continue
		}
		frames = append(frames, Frame{"attempt.upsert", a.view()})
		if a.SessionID != "" {
			s, e := w.session(ctx, a)
			if e != nil {
				return nil, e
			}
			frames = append(frames, Frame{"session.upsert", s})
		}
		if a.ReportID != "" {
			r, e := w.report(ctx, a, a.ReportID)
			if e != nil {
				return nil, e
			}
			frames = append(frames, Frame{"report.upsert", r})
		}
	}
	return frames, nil
}
func (w *Worker) file(ctx context.Context, id string) (File, error) {
	for _, a := range w.durable.Attempts {
		if a.ReportID == "" {
			continue
		}
		r, e := w.ports.Reports.Get(ctx, a.Claim.ProjectID, a.ReportID)
		if e != nil {
			return File{}, e
		}
		for _, o := range r.Artifacts {
			if o.ArtifactID == id && o.ProjectID == a.Claim.ProjectID {
				f, e := w.ports.Blobs.Open(ctx, o)
				if e != nil {
					return File{}, e
				}
				defer f.Close()
				data, e := io.ReadAll(io.LimitReader(f, 8<<20))
				return File{o, data}, e
			}
		}
	}
	return File{}, t.ErrNotFound
}
func (w *Worker) Local(ctx context.Context, q Request) (any, error) {
	if q.Version != 1 || q.WorkerID != w.cfg.Worker.ID {
		return nil, ErrForbidden
	}
	var first, second string
	if len(q.Args) > 0 {
		first = q.Args[0]
	}
	if len(q.Args) > 1 {
		second = q.Args[1]
	}
	switch q.Op {
	case "delivery pending":
		if len(q.Args) != 1 || first == "" {
			return nil, ErrInvalid
		}
		return w.pendingDeliveries(ctx, first)
	case "command show":
		r := w.Lookup(first)
		if r.Phase == "unknown" {
			return r, t.ErrUnknown
		}
		return r, nil
	case "pause", "resume", "attempt cancel", "stop":
		action := q.Op
		if action == "attempt cancel" {
			action = "cancelAttempt"
		}
		r, e := w.Apply(Command{ID: q.Key, Action: action, Actor: "local", AttemptID: first}, true, nil)
		if e == nil && r.Phase != "applied" {
			e = t.ErrState
		}
		return r, e
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fault != nil {
		return nil, t.ErrUnknown
	}
	svc := w.ports.Tasks
	k := t.Key{ProjectID: first, TaskID: second}
	intent := t.Write{ActorID: "local-editor", IdempotencyKey: q.Key}
	var v t.Task
	var e error
	switch q.Op {
	case "status":
		return w.stateView(), nil
	case "module list":
		return w.cfg.Registry(), nil
	case "project init":
		reg, ok := svc.(interface {
			RegisterProject(context.Context, t.Write, string, string) (t.Project, error)
		})
		if !ok {
			return nil, ErrForbidden
		}
		info, e := os.Stat(q.Root)
		if e != nil || !info.IsDir() {
			return nil, ErrInvalid
		}
		if profile := w.supervisor.contractor; profile != nil && profile.ProjectID == first {
			actual, e := filepath.EvalSymlinks(q.Root)
			if e != nil || actual != profile.Repository {
				return nil, ErrForbidden
			}
		} else if dir := w.supervisor.projectsDir; dir != "" {
			expected, err := config.ProjectRoot(dir, first)
			if err != nil || expected != q.Root {
				return nil, ErrForbidden
			}
		}
		p, e := reg.RegisterProject(ctx, intent, first, q.Root)
		w.provisioner.next = time.Time{}
		return Object{"projectId": p.ProjectID, "name": p.Name}, e
	case "project list":
		items, e := projects(ctx, svc)
		out := []Object{}
		for _, p := range items {
			out = append(out, Object{"projectId": p.ProjectID, "name": p.Name})
		}
		return out, e
	case "task list":
		items, _, e := tasks(ctx, svc, first)
		out := []Object{}
		for _, v := range items {
			out = append(out, taskView(v))
		}
		return out, e
	case "task show":
		v, e = svc.Get(ctx, k)
	case "task create":
		v, e = svc.Create(ctx, intent, first, q.Fields)
	case "task edit":
		v, e = svc.Replace(ctx, intent, k, q.Revision, q.Fields)
	case "task delete":
		e = svc.Delete(ctx, intent, k, q.Revision)
		w.provisioner.next = time.Time{}
		return Object{"deleted": second}, e
	case "task queue":
		v, e = svc.Enqueue(ctx, intent, k, q.Revision)
	case "attempt inspect", "attempt resolve":
		if len(q.Args) != 1 || first == "" {
			return nil, ErrInvalid
		}
		for _, a := range w.durable.Attempts {
			if first == a.Claim.AttemptID {
				return a.reconcileInterrupted(ctx, w, q)
			}
		}
		return nil, t.ErrNotFound
	case "attempt list":
		out := []Object{}
		for _, a := range w.durable.Attempts {
			if a.Claim.Key == k && a.Stage != "absent" {
				item := a.view()
				item["budgetMs"] = a.BudgetMS
				if a.Git != nil {
					item["baseCommit"] = a.Git.Commit
					item["isolation"] = a.Git.Isolation
					item["contractorResult"] = a.Git.Result.Reason
					if a.Workspace != "" {
						_, err := os.Lstat(a.Workspace)
						item["workspaceRetained"] = !os.IsNotExist(err)
					}
				}
				item["reconciliationChecks"] = a.Rechecks
				if a.Status == "unknown" {
					item["pendingStage"] = a.Stage
				}
				item["previousAttemptId"] = a.PreviousID
				out = append(out, item)
			}
		}
		return out, nil
	case "session tail", "logs", "report show":
		if first == "" {
			return nil, ErrInvalid
		}
		for _, a := range w.durable.Attempts {
			if q.Op == "session tail" && first == a.SessionID {
				return w.session(ctx, a)
			}
			if q.Op == "report show" && (first == a.ReportID || a.Git != nil && first == a.Git.PreliminaryID) {
				return w.report(ctx, a, first)
			}
			if q.Op == "logs" && first == a.Claim.AttemptID {
				events, _, e := w.ports.Logs.Read(ctx, a.Claim.ProjectID, first, "", 1000)
				return events, e
			}
		}
		return nil, t.ErrNotFound
	case "artifact get":
		return w.file(ctx, first)
	default:
		return nil, ErrInvalid
	}
	w.provisioner.next = time.Time{}
	return taskView(v), e
}
