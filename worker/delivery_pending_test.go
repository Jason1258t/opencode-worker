package worker

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
)

type alteredReports struct{ st.TaskReports }

func (s alteredReports) Get(ctx context.Context, project, id string) (st.Report, error) {
	r, err := s.TaskReports.Get(ctx, project, id)
	if err == nil {
		r.Artifacts[0].ArtifactID = "unrelated"
	}
	return r, err
}

type alteredBlob struct{ st.BlobStore }

func (s alteredBlob) Stat(ctx context.Context, project, id string) (st.Object, error) {
	o, err := s.BlobStore.Stat(ctx, project, id)
	o.SHA256 = "unrelated"
	return o, err
}

func TestDeliveryPending(t *testing.T) {
	ctx := t.Context()
	var delivered atomic.Bool
	type slowRead struct{}
	entered, resume := make(chan struct{}), make(chan struct{})
	gate := testGate{"pinned", func(ctx context.Context, _ [4]string) ([]st.Receipt, error) {
		if ctx.Value(slowRead{}) != nil {
			close(entered)
			select {
			case <-resume:
				return nil, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if delivered.Load() {
			return []st.Receipt{{Kind: "branch", OperationID: "one", Status: "confirmed"}}, nil
		}
		return nil, nil
	}}
	f := pendingDelivery(t, gate)
	a := f.w.durable.Attempts[0]
	q := Request{Version: 1, WorkerID: "home", Op: "delivery pending", Args: []string{"site"}}
	want := DeliveryCandidate{
		ProjectID: "site", TaskID: f.parent.TaskID, AttemptID: a.Claim.AttemptID, SHA256: a.Git.Result.SHA256,
		ArtifactID: "patch-" + a.Claim.AttemptID, ProfileID: a.Git.ProfileID, BaseCommit: a.Git.Commit, Tree: a.Git.Result.Tree, DeliveryID: gate.id, Due: a.Due,
	}
	check := func(t *testing.T, expected ...DeliveryCandidate) {
		t.Helper()
		before := f.w.Status()
		v, err := f.w.Local(ctx, q)
		must(t, err)
		got, ok := v.([]DeliveryCandidate)
		if !ok || got == nil || !slices.Equal(got, expected) || f.w.Status() != before || f.remote.calls != 0 {
			t.Fatalf("unexpected result or side effect: %v", v)
		}
	}
	check(t, want)
	for _, args := range [][]string{nil, {""}, {"site", "extra"}, {"another"}} {
		bad := q
		bad.Args = args
		wantErr := ErrInvalid
		if len(args) == 1 && args[0] == "another" {
			wantErr = ErrForbidden
		}
		if _, err := f.w.Local(ctx, bad); !errors.Is(err, wantErr) {
			t.Fatalf("%v: %v", args, err)
		}
	}
	current, err := f.remote.Lookup(ctx, a.Claim.Key, a.Claim.Generation, a.Claim.AttemptID)
	must(t, err)
	for _, mode := range []string{"owner", "generation", "fence", "lease", "finished", "due", "profile", "verification", "report", "blob", "gate error", "already delivered"} {
		t.Run(mode, func(t *testing.T) {
			ports, execution, original, git := f.w.ports, f.w.provisioner.execution, *a, *a.Git
			defer func() {
				f.w.ports, f.w.provisioner.execution, *a = ports, execution, original
				*a.Git = git
				delivered.Store(false)
			}()
			grant := *current.Grant
			resolution := ts.Resolution{Status: "active", Grant: &grant}
			switch mode {
			case "owner":
				grant.WorkerID = "another"
			case "generation":
				grant.Generation++
			case "fence":
				grant.Fence = "another"
			case "lease":
				grant.ValidUntil = time.Now()
			case "finished":
				resolution.Status = "finished"
			case "due":
				a.Due = time.Now()
			case "profile":
				a.Git.DeliveryID = "changed"
			case "verification":
				a.Git.Result.Reason = "failed"
			case "report":
				f.w.ports.Reports = alteredReports{ports.Reports}
			case "blob":
				f.w.ports.Blobs = alteredBlob{ports.Blobs}
			case "gate error":
				f.w.ports.Delivery = testGate{gate.id, func(context.Context, [4]string) ([]st.Receipt, error) { return nil, ts.ErrUnknown }}
			case "already delivered":
				delivered.Store(true)
			}
			f.w.provisioner.execution = &leasePort{Execution: execution, reply: func(int) (ts.Resolution, error) { return resolution, nil }}
			check(t)
		})
	}
	f.statuses(t, "running", "blocked")
	f.open(t, gate)
	check(t, want)
	f.statuses(t, "running", "blocked")
	// Hold a stale pending response while the independent supervisor reads
	// confirmation. The local reader must neither block nor undo that advance.
	result := make(chan error, 1)
	go func() {
		v, err := f.w.Local(context.WithValue(ctx, slowRead{}, true), q)
		if err == nil && len(v.([]DeliveryCandidate)) != 0 {
			err = errors.New("returned an already confirmed candidate")
		}
		result <- err
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("delivery reader did not inspect the gate")
	}
	delivered.Store(true)
	func() {
		f.w.mu.Lock()
		defer f.w.mu.Unlock()
		f.until(t, "confirmed")
	}()
	close(resume)
	must(t, <-result)
	check(t)
	f.until(t, "finishing")
	f.statuses(t, "done", "queued")
}
