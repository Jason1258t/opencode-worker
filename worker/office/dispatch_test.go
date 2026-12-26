package office

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func plan() Plan {
	return Plan{Project: "site", Supervisor: "supervisor", Bindings: []Binding{
		{"alice", "documentation", "health", "order-audit"},
		{"janitor", "cleanup", "cache", "cache-cleanup"},
	}, Audits: []Audit{{"health", "alice", 3600}}}
}

func pass(t *testing.T, s *Store, p Plan) DispatchResult {
	t.Helper()
	r, e := s.Dispatch(t.Context(), "supervisor", p, s.LocalAdapters())
	if e != nil {
		t.Fatal(e)
	}
	return r
}

func TestRecurringAuditAndViewer(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	now := time.Now().UTC().Truncate(time.Hour).Add(70 * time.Minute)
	s.now = func() time.Time { return now }
	p := plan()
	if _, e := s.Dispatch(t.Context(), "alice", p, s.LocalAdapters()); !errors.Is(e, ErrDenied) {
		t.Fatal(e)
	}
	bad := plan()
	bad.Bindings[0].Actor = "janitor"
	if _, e := s.Dispatch(t.Context(), "supervisor", bad, s.LocalAdapters()); !errors.Is(e, ErrDenied) {
		t.Fatal(e)
	}
	bad = plan()
	bad.Bindings[0].Kind = "delivery"
	bad.Bindings[0].Adapter = "custom"
	custom := s.LocalAdapters()
	custom["custom"] = custom["order-audit"]
	if _, e := s.Dispatch(t.Context(), "supervisor", bad, custom); !errors.Is(e, ErrDenied) {
		t.Fatal(e)
	}
	r := pass(t, s, p)
	if len(r.Audits) != 1 || len(r.Submitted) != 1 || len(r.Unknown) != 0 {
		t.Fatal(r)
	}
	id := r.Audits[0]
	if r := pass(t, s, p); len(r.Audits)+len(r.Submitted) != 0 {
		t.Fatalf("double audit %+v", r)
	}
	now = now.Add(time.Hour)
	r = pass(t, s, p)
	if len(r.Audits) != 1 || r.Audits[0] == id {
		t.Fatal(r)
	}
	list, e := s.Dashboard(t.Context(), "site")
	if e != nil || len(list) != 2 || list[0].ID != r.Audits[0] || list[1].ID != id || list[0].State != "submitted" {
		t.Fatal(e, list)
	}
	if _, e = s.Dashboard(t.Context(), "missing"); !errors.Is(e, ErrDenied) {
		t.Fatal(e)
	}
	if q, e := s.Dashboard(t.Context(), "other"); e != nil || len(q) > 0 {
		t.Fatal(q, e)
	}
	// No automated approval, even with repeated dispatch.
	fails(t, s, "alice", edit(id, "approve"), ErrDenied)
	ok(t, s, "supervisor", edit(id, "approve"))
}

func TestAtMostOnceWithLostAdapter(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	a, b := fixture(t, dir, roster(t)), fixture(t, dir, roster(t))
	p := plan()
	p.Audits = nil
	ok(t, a, "supervisor", issue("sweep", "cleanup", "janitor", "cache"))
	var calls atomic.Int32
	adapters := a.LocalAdapters()
	adapters["cache-cleanup"] = func(ctx context.Context, j Job) (Finding, error) {
		calls.Add(1)
		list, e := b.Dashboard(ctx, j.Project)
		if e != nil || len(list) != 1 || list[0].State != "unknown" {
			t.Error("missing durable checkpoint", e, list)
		}
		return Finding{}, errors.New("response lost")
	}
	results := make(chan error, 2)
	for _, s := range []*Store{a, b} {
		go func() { _, e := s.Dispatch(t.Context(), "supervisor", p, adapters); results <- e }()
	}
	for range 2 {
		if e := <-results; e != nil {
			t.Fatal(e)
		}
	}
	a.Close()
	b.Close()
	s := fixture(t, dir, roster(t))
	if _, e := s.Dispatch(t.Context(), "supervisor", p, adapters); e != nil || calls.Load() != 1 {
		t.Fatal(e, calls.Load())
	}
	ok(t, s, "supervisor", issue("sweep2", "cleanup", "janitor", "cache"))
	if r := pass(t, s, p); len(r.Submitted)+len(r.Unknown) != 0 {
		t.Fatal("bypassed unknown effect", r)
	}
	show := ok(t, s, "janitor", Request{Action: "show", ID: "sweep"}).Order
	if show.State != "unknown" || len(show.History) != 3 {
		t.Fatal(show)
	}
	reconcile := edit("sweep", "reconcile")
	reconcile.Text = "confirmed by owner"
	reconcile.Evidence = "owner-check"
	ok(t, s, "janitor", reconcile)
	if r := pass(t, s, p); len(r.Submitted) != 1 || r.Submitted[0] != "sweep2" {
		t.Fatal(r)
	}
}

func TestCacheOwnershipAndLease(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, roster(t))
	p := plan()
	p.Audits = nil
	if _, e := s.PutCache(t.Context(), "site", "../cache", []byte("x")); !errors.Is(e, ErrDenied) {
		t.Fatal(e)
	}
	store := func(blob string) string {
		key, e := s.PutCache(t.Context(), "site", "cache", []byte(blob))
		if e != nil {
			t.Fatal(e)
		}
		return filepath.Join(dir, "cache", "site", "cache", key)
	}
	keep := store("changed")
	if e := os.WriteFile(keep, []byte("altered"), 0600); e != nil {
		t.Fatal(e)
	}
	target := store("disposable")
	indirect := store("linked")
	if e := os.Remove(indirect); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink(keep, indirect); e != nil {
		t.Fatal(e)
	}
	held := store("hardlink")
	if e := os.Link(held, filepath.Join(dir, "copy")); e != nil {
		t.Fatal(e)
	}
	unowned := filepath.Join(filepath.Dir(target), "foreign")
	if e := os.WriteFile(unowned, []byte("foreign"), 0600); e != nil {
		t.Fatal(e)
	}
	locker, e := s.LeaseCache("site", "cache")
	if e != nil {
		t.Fatal(e)
	}
	ok(t, s, "supervisor", issue("hold", "cleanup", "janitor", "cache"))
	pass(t, s, p)
	if _, e = os.Stat(target); e != nil {
		t.Fatal(e)
	}
	o := ok(t, s, "supervisor", Request{Action: "show", ID: "hold"}).Order
	if o.State != "submitted" || !strings.Contains(o.History[3].Text, "active cache lease") {
		t.Fatal(o)
	}
	if e = locker.Close(); e != nil {
		t.Fatal(e)
	}
	ok(t, s, "supervisor", issue("clean", "cleanup", "janitor", "cache"))
	pass(t, s, p)
	if _, e = os.Stat(target); !os.IsNotExist(e) {
		t.Fatal(e)
	}
	for _, path := range []string{keep, indirect, unowned, held} {
		if _, e = os.Lstat(path); e != nil {
			t.Fatal(e)
		}
	}
	o = ok(t, s, "supervisor", Request{Action: "show", ID: "clean"}).Order
	if o.State != "submitted" || !strings.Contains(o.History[3].Text, "removed=1 logicalBytes=10") {
		t.Fatal(o)
	}
}
