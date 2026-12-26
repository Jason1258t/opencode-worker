package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"forge.local/dispatch"
	"forge.local/exchange"
	"forge.local/worker"
	"forge.local/worker/config"
	"forge.local/worker/delivery"
	"forge.local/worker/gitremote"
	"forge.local/worker/office"
	"forge.local/worker/projectprofile"
	"forge.local/worker/projectprofile/install"
)

type testOutbox struct{ sent []exchange.Order }

func (q *testOutbox) Send(_ context.Context, o exchange.Order) error {
	q.sent = append(q.sent, o)
	return nil
}
func (q *testOutbox) Lookup(context.Context, string) (exchange.Receipt, error) {
	return exchange.Receipt{State: "pending"}, nil
}

func TestDispatchPinsRegisteredRevision(t *testing.T) {
	root := projectsDir(t)
	var cfg config.Config
	cfg.Worker.DataDir = root
	journal := filepath.Join(root, "delivery")
	id := "alpha"
	p := setup(t, root, id)
	src := &source{items: map[string]worker.DeliveryCandidate{}, files: map[string]worker.File{}}
	src.seed(t, p, journal)
	repo := filepath.Join(p.dir, "repo")
	git(t, root, "clone", "--quiet", "--no-hardlinks", "--template=", filepath.Join(p.dir, "work.git"), repo)
	target := gitremote.Binding{Project: id, Initial: p.profile.Chain.BaseCommit}
	contractor := func(timeout int) []byte {
		raw, err := json.Marshal(map[string]any{"projectId": id, "commit": target.Initial, "version": 1, "repository": repo, "argv": []string{"/usr/bin/true"}, "verifyArgv": []string{"/usr/bin/true"}, "paths": []string{"result"}, "timeoutMs": timeout, "isolation": "trusted"})
		check(t, err)
		return raw
	}
	check(t, install.New(p.dir, p.dir, target, []byte(`{"revision":1}`), contractor(1000)))
	if _, ok := loadProject(p.dir, id); ok {
		t.Fatal("unconfirmed project")
	}
	pending, err := projectprofile.Pending(p.dir)
	check(t, err)
	check(t, pending.Activate())
	before, ok := loadProject(p.dir, id)
	if !ok {
		t.Fatal("first revision")
	}
	execution, err := cfg.Project(root, id)
	check(t, err)
	if before.policy.ContractorProfile != execution.Contractor.Digest() {
		t.Fatal("unexpected initial binding")
	}
	selected, err := projectprofile.Open(p.dir)
	check(t, err)
	update, err := install.Edit(selected, target, []byte(`{"revision":2}`), contractor(2500))
	check(t, err)
	staged, ok := loadProject(p.dir, id)
	if !ok || staged.policy != before.policy {
		t.Fatal("unpublished dispatch settings")
	}
	defer update.Close()
	check(t, update.Activate())
	after, ok := loadProject(p.dir, id)
	if !ok || before.policy == after.policy {
		t.Fatal("second revision")
	}
	current, err := cfg.Project(root, id)
	check(t, err)
	if current.Contractor.Digest() != after.policy.ContractorProfile || current.Delivery.Identity() != execution.Delivery.Identity() {
		t.Fatal("wrong new binding")
	}
	store, err := office.Open(filepath.Join(p.dir, "office"), after.roster)
	check(t, err)
	defer store.Close()
	d, err := dispatch.New(after.policy, after.roster, after.profile, journal, src, store)
	check(t, err)
	queue := &testOutbox{}
	candidate := src.items[id]
	candidate.ProfileID = before.policy.ContractorProfile
	src.items[id] = candidate
	if e := d.Poll(t.Context(), queue); !errors.Is(e, delivery.ErrDenied) || len(queue.sent) != 0 {
		t.Fatal("old result admitted", e)
	}
	candidate.ProfileID = after.policy.ContractorProfile
	src.items[id] = candidate
	check(t, d.Poll(t.Context(), queue))
	if len(queue.sent) != 1 {
		t.Fatal("valid delivery not issued")
	}
	active, err := projectprofile.Open(p.dir)
	check(t, err)
	check(t, os.WriteFile(filepath.Join(active.Directory(), "contractor.json"), contractor(1000), 0600))
	if _, ok := loadProject(p.dir, id); ok {
		t.Fatal("dispatcher accepted mixed settings")
	}
}
