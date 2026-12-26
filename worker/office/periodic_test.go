package office

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func periodicPlan() Plan {
	p := plan()
	p.Audits = nil
	p.Periodic = []Periodic{
		{"review", "alice", "documentation", "health", 60},
		{"sweep", "janitor", "cleanup", "cache", 3600},
	}
	return p
}

func TestPeriodicConcurrent(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	checkPeriodicConcurrent(t, fixture(t, dir, roster(t)), fixture(t, dir, roster(t)))
}

func checkPeriodicConcurrent(t *testing.T, a, b *Store) {
	t.Helper()
	p := periodicPlan()
	type outcome struct {
		result DispatchResult
		err    error
	}
	done := make(chan outcome, 2)
	for _, s := range []*Store{a, b} {
		go func() {
			r, err := s.Dispatch(t.Context(), p.Supervisor, p, s.LocalAdapters())
			done <- outcome{r, err}
		}()
	}
	var ids []string
	for range 2 {
		out := <-done
		if out.err != nil || len(out.result.Unknown) != 0 {
			t.Fatal(out)
		}
		ids = append(ids, out.result.Periodic...)
	}
	if len(ids) != 2 {
		t.Fatal(ids)
	}
	kinds := map[string]bool{}
	for _, id := range ids {
		o := ok(t, a, p.Supervisor, Request{Action: "show", ID: id}).Order
		if o.State != "submitted" || len(o.History) != 4 || o.History[2].State != "unknown" || o.History[2].Evidence == "" || o.History[3].Evidence == "" || kinds[o.Kind] {
			t.Fatal(o)
		}
		kinds[o.Kind] = true
	}
	if !kinds["documentation"] || !kinds["cleanup"] {
		t.Fatal(kinds)
	}
}

func TestPeriodicRestartAndInterval(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, roster(t))
	base := time.Now().UTC().Add(time.Hour)
	now := base
	clock := func() time.Time { return now }
	s.now = clock
	p := periodicPlan()
	put := func(data string) string {
		key, err := s.PutCache(t.Context(), p.Project, "cache", []byte(data))
		if err != nil {
			t.Fatal(err)
		}
		return filepath.Join(dir, "cache", p.Project, "cache", key)
	}
	first := put("one")
	r := pass(t, s, p)
	if len(r.Periodic) != 2 || len(r.Submitted) != 2 {
		t.Fatal(r)
	}
	if _, err := os.Stat(first); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	second := put("two")
	s.Close()
	s = fixture(t, dir, roster(t))
	s.now = clock
	p.Periodic[1].EverySeconds = 60
	p.Periodic[1].ID = "renamed"
	for _, offset := range []time.Duration{-time.Hour, 0, 59 * time.Second, time.Minute, 59 * time.Minute} {
		now = base.Add(offset)
		got := pass(t, s, p)
		want := 0
		if offset >= time.Minute {
			want = 1
		}
		if len(got.Periodic) != want || len(got.Submitted) != want {
			t.Fatal(offset, got)
		}
		if _, err := os.Stat(second); err != nil {
			t.Fatal("old deadline bypassed", offset, err)
		}
	}
	now = base.Add(time.Hour)
	if got := pass(t, s, p); len(got.Periodic) != 2 || got.Periodic[1] == r.Periodic[1] {
		t.Fatal(got)
	}
	if _, err := os.Stat(second); !os.IsNotExist(err) {
		t.Fatal(err)
	}
	p.Periodic = p.Periodic[1:]
	p.Periodic[0].EverySeconds = 7200
	now = now.Add(time.Hour)
	if got := pass(t, s, p); len(got.Periodic) != 0 {
		t.Fatal("new longer period bypassed", got)
	}
	now = now.Add(24 * time.Hour)
	if got := pass(t, s, p); len(got.Periodic) != 1 {
		t.Fatal("missed intervals replayed", got)
	}
}

func TestPeriodicUnconfirmedCleanup(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, roster(t))
	now := time.Now().UTC().Add(time.Hour)
	s.now = func() time.Time { return now }
	p := periodicPlan()
	p.Periodic = p.Periodic[1:]
	adapters := s.LocalAdapters()
	adapters["cache-cleanup"] = func(ctx context.Context, j Job) (Finding, error) {
		return Finding{}, errors.New("lost response")
	}
	r, err := s.Dispatch(t.Context(), p.Supervisor, p, adapters)
	if err != nil || len(r.Unknown) != 1 {
		t.Fatal(r, err)
	}
	s.Close()
	s = fixture(t, dir, roster(t))
	now = now.Add(48 * time.Hour)
	s.now = func() time.Time { return now }
	if got := pass(t, s, p); len(got.Periodic) != 0 {
		t.Fatal(got)
	}
	req := edit(r.Unknown[0], "reconcile")
	req.Text, req.Evidence = "operator confirmed effect", "verified"
	ok(t, s, "janitor", req)
	if got := pass(t, s, p); len(got.Periodic) != 0 {
		t.Fatal("immediate repeat after reconciliation", got)
	}
	now = now.Add(time.Hour)
	if got := pass(t, s, p); len(got.Submitted) != 1 {
		t.Fatal(got)
	}
}

func TestPeriodicHeldResource(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	ok(t, s, "supervisor", issue("manual", "cleanup", "janitor", "cache"))
	ok(t, s, "janitor", edit("manual", "start"))
	p := periodicPlan()
	p.Periodic[0], p.Periodic[1] = p.Periodic[1], p.Periodic[0]
	if got := pass(t, s, p); len(got.Submitted) != 1 || len(got.Periodic) != 1 {
		t.Fatal(got)
	}
	p.Periodic = nil
	ok(t, s, "janitor", Request{Action: "submit", ID: "manual", Key: "manual-finish", Text: "done", Evidence: "check"})
	if got := pass(t, s, p); len(got.Submitted) != 0 {
		t.Fatal("pending cleanup survived revocation", got)
	}
}

func TestPeriodicRejectBeforeIssue(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	adapters := s.LocalAdapters()
	adapters["custom"] = func(context.Context, Job) (Finding, error) { t.Fatal("custom code ran"); return Finding{}, nil }
	for name, editPlan := range map[string]func(*Plan){
		"duplicate-id":    func(p *Plan) { p.Periodic[1].ID = "review" },
		"duplicate-cache": func(p *Plan) { p.Periodic = append(p.Periodic, Periodic{"other", "janitor", "cleanup", "cache", 60}) },
		"legacy-subject":  func(p *Plan) { p.Audits = plan().Audits },
		"legacy-id":       func(p *Plan) { p.Periodic = p.Periodic[1:]; p.Periodic[0].ID = "health"; p.Audits = plan().Audits },
		"no-binding":      func(p *Plan) { p.Bindings = p.Bindings[:1] },
		"mismatch":        func(p *Plan) { p.Periodic[1].Subject = "go-cache" },
		"wrong-actor":     func(p *Plan) { p.Periodic[0].Actor = "bob" },
		"delivery":        func(p *Plan) { p.Periodic[1].Kind = "delivery" },
		"custom":          func(p *Plan) { p.Bindings[1].Adapter = "custom" },
		"unlisted":        func(p *Plan) { p.Bindings[1].Subject = "other"; p.Periodic[1].Subject = "other" },
		"path":            func(p *Plan) { p.Periodic[1].Subject = "../cache" },
		"short":           func(p *Plan) { p.Periodic[0].EverySeconds = 59 },
		"long":            func(p *Plan) { p.Periodic[0].EverySeconds = 30*86400 + 1 },
		"invalid-id":      func(p *Plan) { p.Periodic[1].ID = strings.Repeat("x", 64) },
	} {
		t.Run(name, func(t *testing.T) {
			p := periodicPlan()
			editPlan(&p)
			if _, err := s.Dispatch(t.Context(), p.Supervisor, p, adapters); !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrDenied) {
				t.Fatal(err)
			}
			if list, err := s.Dashboard(t.Context(), p.Project); err != nil || len(list) != 0 {
				t.Fatal(list, err)
			}
		})
	}
}

func TestPeriodicReceiptAfterRevocation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, roster(t))
	p := periodicPlan()
	p.Periodic = p.Periodic[1:]
	bindings, err := s.validatePlan(p.Supervisor, p, s.LocalAdapters())
	if err != nil {
		t.Fatal(err)
	}
	job, fn, err := s.reservePeriodic(t.Context(), p, p.Periodic[0], bindings)
	if err != nil || fn == nil {
		t.Fatal(job, err)
	}
	finding, err := fn(t.Context(), job)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.recordReceipt(t.Context(), p, job, finding); err != nil {
		t.Fatal(err)
	}
	s.Close()

	// The receipt survived but the submitting process did not. Reopening
	// with revoked rights must neither run the adapter nor submit the result.
	revoked := roster(t)
	delete(revoked.Policies, p.Project)
	s = fixture(t, dir, revoked)
	if _, err = s.Dispatch(t.Context(), p.Supervisor, p, s.LocalAdapters()); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	s.Close()
	s = fixture(t, dir, roster(t))
	s.now = func() time.Time { return job.Deadline.Add(time.Hour) }
	adapters := s.LocalAdapters()
	adapters["cache-cleanup"] = func(context.Context, Job) (Finding, error) {
		t.Fatal("replayed a completed effect")
		return Finding{}, nil
	}
	got, err := s.Dispatch(t.Context(), p.Supervisor, p, adapters)
	if err != nil || len(got.Recovered) != 1 || got.Recovered[0] != job.ID || len(got.Periodic) != 0 {
		t.Fatal(got, err)
	}
}
