package dispatch

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	"forge.local/exchange"
	"forge.local/exchange/brokertest"
	"forge.local/worker"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
	"forge.local/worker/strictjson"
)

type fixtureSource struct {
	items []worker.DeliveryCandidate
	file  worker.File
}

func (s *fixtureSource) Pending(context.Context, string) ([]worker.DeliveryCandidate, error) {
	return s.items, nil
}
func (s *fixtureSource) Artifact(context.Context, string) (worker.File, error) { return s.file, nil }

type queue struct{ sent []exchange.Order }

func (q *queue) Send(_ context.Context, o exchange.Order) error {
	q.sent = append(q.sent, o)
	return nil
}
func (q *queue) Lookup(context.Context, string) (exchange.Receipt, error) {
	return exchange.Receipt{State: "pending"}, nil
}
func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func fixture(t *testing.T) (*Dispatcher, *fixtureSource, string, func() *Dispatcher) {
	t.Helper()
	var roster office.Config
	check(t, strictjson.Read("../worker/office/example.json", &roster))
	root := t.TempDir()
	stage := filepath.Join(root, "staging")
	check(t, os.Mkdir(stage, 0700))
	state := filepath.Join(root, "delivery")
	profile := delivery.Profile{ProjectID: "site", Reviewer: "qa", Publisher: "release", Version: 1, Steps: []delivery.Step{{Kind: "deploy", Target: filepath.Join(stage, "{attempt}")}}}
	policy := Policy{Project: "site", Contractor: "coder", Destination: "staging"}
	data := []byte("trusted artifact")
	src := &fixtureSource{file: worker.File{Meta: st.Object{ProjectID: "site", ArtifactID: "patch-run1", SizeBytes: int64(len(data)), SHA256: hash(data)}, Data: data}}
	open := func() *Dispatcher {
		store, err := office.Open(filepath.Join(root, "office"), roster)
		check(t, err)
		t.Cleanup(func() { store.Close() })
		d, err := New(policy, roster, profile, state, src, store)
		check(t, err)
		return d
	}
	d := open()
	src.items = []worker.DeliveryCandidate{{ProjectID: "site", TaskID: "task", AttemptID: "run1", SHA256: hash(data), ArtifactID: "patch-run1", Due: time.Now().UTC().Add(time.Hour), DeliveryID: d.identity, ProfileID: hash([]byte("contractor"))}}
	return d, src, filepath.Join(stage, "run1", "package.bin"), open
}
func TestApprovalAndRecheck(t *testing.T) {
	ctx := t.Context()
	d, src, path, _ := fixture(t)
	q := new(queue)
	verify, ship := ids("run1")
	check(t, d.Poll(ctx, q))
	o, err := d.step(ctx, "coder", verify, "show", office.Request{})
	check(t, err)
	if o.State != "submitted" || len(q.sent) != 0 {
		t.Fatal("automatic approval without policy")
	}
	_, err = d.step(ctx, "coder", verify, "approve", office.Request{})
	check(t, err)
	check(t, d.Poll(ctx, q))
	check(t, d.Poll(ctx, q))
	if len(q.sent) != 2 || q.sent[0] != q.sent[1] || q.sent[0].ID != ship {
		t.Fatal("unstable outbox")
	}
	bad := q.sent[0]
	bad.Input = hash([]byte("forged"))
	if _, err = d.Run(ctx, bad); err == nil {
		t.Fatal("forged order")
	}
	src.items[0].DeliveryID = "other"
	if _, err = d.Run(ctx, q.sent[0]); err == nil {
		t.Fatal("changed policy")
	}
	src.items[0].DeliveryID = d.identity
	src.file.Data = []byte("tampered")
	if _, err = d.Run(ctx, q.sent[0]); err == nil {
		t.Fatal("changed bytes")
	}
	src.items = nil
	if _, err = d.Run(ctx, q.sent[0]); err == nil {
		t.Fatal("lost authority")
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("unexpected effect")
	}
}
func TestBranchApprovalPinnedToContractor(t *testing.T) {
	d, src, _, _ := fixture(t)
	var cfg office.Config
	check(t, strictjson.Read("../worker/office/example.json", &cfg))
	p := d.policy
	p.AutoApproveBranchProfile = src.items[0].ProfileID
	if _, err := New(p, cfg, d.profile, d.service.StateDir, src, d.store); err == nil {
		t.Fatal("branch permission allowed deploy")
	}
	p.AutoApproveBranchProfile = ""
	p.AutoApprovePatch = true
	if _, err := New(p, cfg, d.profile, d.service.StateDir, src, d.store); err == nil {
		t.Fatal("missing patch criterion")
	}
	p.AutoApprovePatch = false
	p.AutoApproveBranchProfile = src.items[0].ProfileID
	profile := d.profile
	profile.Steps = []delivery.Step{{Kind: "branch", Target: filepath.Join(t.TempDir(), "project.git"), Ref: "review/{attempt}"}}
	branch, err := New(p, cfg, profile, d.service.StateDir, src, d.store)
	check(t, err)
	q := new(queue)
	src.items[0].DeliveryID = branch.identity
	src.items[0].ProfileID = hash([]byte("replacement"))
	if err = branch.Poll(t.Context(), q); err == nil || len(q.sent) > 0 {
		t.Fatal("changed verifier")
	}
	src.items[0].ProfileID = p.AutoApproveBranchProfile
	check(t, branch.Poll(t.Context(), q))
	if len(q.sent) != 1 {
		t.Fatal("missing approved order")
	}
}
func TestRecoveryAfterWorkerFinish(t *testing.T) {
	nc, restart := brokertest.Start(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	bus, err := exchange.Open(ctx, nc, "site", "delivery")
	check(t, err)
	d, src, path, open := fixture(t)
	verify, ship := ids("run1")
	check(t, d.Poll(ctx, bus))
	_, err = d.step(ctx, "coder", verify, "approve", office.Request{})
	check(t, err)
	check(t, d.Poll(ctx, bus))
	check(t, d.Poll(ctx, bus))
	check(t, bus.Take(ctx, "delivery", d))
	data, err := os.ReadFile(path)
	check(t, err)
	if string(data) != string(src.file.Data) {
		t.Fatal("delivery mismatch")
	}
	// Drop the reply before Office sees it. The Worker no longer advertises
	// this attempt and the restarted dispatcher cannot read its source.
	src.items = nil
	src.file = worker.File{}
	check(t, d.store.Close())
	d = open()
	bus, err = exchange.Open(ctx, restart(), "site", "delivery")
	check(t, err)
	check(t, os.WriteFile(path, []byte("drift"), 0600))
	if err = d.Poll(ctx, bus); err == nil {
		t.Fatal("broker proof accepted despite drift")
	}
	check(t, os.WriteFile(path, data, 0600))
	check(t, d.Poll(ctx, bus))
	check(t, d.Poll(ctx, bus))
	o, err := d.step(ctx, "release", ship, "show", office.Request{})
	check(t, err)
	r, err := bus.Lookup(ctx, ship)
	check(t, err)
	if o.State != "approved" || len(o.History) != 5 || o.History[3].Evidence != r.Proof || r.Proof == "" {
		t.Fatal("receipt mismatch after restart")
	}
	if _, err = d.store.PendingDeliveries(ctx, "site", "alice"); !errors.Is(err, office.ErrDenied) {
		t.Fatal("role escalation")
	}
}
