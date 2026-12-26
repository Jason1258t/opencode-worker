package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func tempStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "state.db"))
	must(t, err)
	t.Cleanup(func() { s.Close() })
	return s
}
func fixtures(t *testing.T) []Event {
	t.Helper()
	req := Event{ID: "request-1", Kind: "request", Model: "provider/model", Harness: "cli", Origin: "demo", RequestID: "r1"}
	call := req
	call.ID = "call-1"
	call.Kind = "call"
	call.CallID = "c1"
	call.Outcome = "success"
	quality := req
	quality.ID = "quality-1"
	quality.Kind = "quality"
	quality.Outcome = "passed"
	return []Event{req, call, quality}
}
func TestSummary(t *testing.T) {
	ctx := t.Context()
	s := tempStore(t)
	f := fixtures(t)
	for _, e := range f {
		must(t, s.Record(ctx, e))
		must(t, s.Record(ctx, e))
	}
	sum, err := s.Summary(ctx)
	must(t, err)
	i := sum.Items[0]
	if i.OutputTokens != nil || i.TTFTP95Ms != nil || i.Requests != 1 || i.Calls != 1 || i.Passed != 1 {
		t.Fatal(i)
	}
	for n := int64(1); n <= 20; n++ {
		e := f[1]
		e.Origin = "live"
		e.ID = fmt.Sprintf("live-%d", n)
		e.CallID = e.ID
		e.RequestID = "logical"
		e.TTFTMs = &n
		e.OutputTokens = &n
		if n == 1 {
			e.Outcome = "error"
		}
		must(t, s.Record(ctx, e))
	}
	sum, err = s.Summary(ctx)
	must(t, err)
	i = sum.Items[1]
	if *i.TTFTP95Ms != 19 || *i.OutputTokens != 210 || i.Errors != 1 || i.Requests != 0 || i.Calls != 20 {
		t.Fatal(i)
	}
	p := filepath.Join(t.TempDir(), "summary.json")
	must(t, s.Export(ctx, p))
	b, err := os.ReadFile(p)
	must(t, err)
	if !json.Valid(b) {
		t.Fatal("JSON")
	}
}
func TestInvalidAndDuplicates(t *testing.T) {
	ctx := t.Context()
	s := tempStore(t)
	e := fixtures(t)[1]
	must(t, s.Record(ctx, e))
	e.ID = "other"
	if err := s.Record(ctx, e); err != ErrConflict {
		t.Fatal(err)
	}
	e.ID = "call-1"
	e.Model = "other"
	if err := s.Record(ctx, e); err != ErrConflict {
		t.Fatal(err)
	}
	e.ID = "secret"
	e.Model = "sk-foo"
	if err := s.Record(ctx, e); err != ErrInvalid {
		t.Fatal(err)
	}
	if _, err := s.Flush(ctx, "postgresql://localhost/db?sslmode=disable", 1); err != ErrDestination {
		t.Fatal(err)
	}
}
func TestDurableOutbox(t *testing.T) {
	ctx := t.Context()
	p := filepath.Join(t.TempDir(), "state.db")
	s, err := Open(p)
	must(t, err)
	must(t, s.Record(ctx, fixtures(t)[0]))
	must(t, s.Close())
	s, err = Open(p)
	must(t, err)
	defer s.Close()
	count := 0
	_, err = s.flush(ctx, 10, func(context.Context, []message) error { count++; return errors.New("offline") })
	if err != ErrDelivery || count != 3 {
		t.Fatal(err, count)
	}
	n, err := s.Pending(ctx)
	must(t, err)
	if n != 1 {
		t.Fatal(n)
	}
	n, err = s.flush(ctx, 10, func(context.Context, []message) error { return nil })
	must(t, err)
	if n != 1 {
		t.Fatal(n)
	}
}
func TestBench(t *testing.T) {
	s := tempStore(t)
	f, err := os.Open("testdata/replay.ndjson")
	must(t, err)
	defer f.Close()
	dec := json.NewDecoder(f)
	for _, want := range []string{"passed", "failed", "unknown"} {
		var tr Trace
		must(t, dec.Decode(&tr))
		for range 2 {
			result, err := s.Replay(t.Context(), tr)
			must(t, err)
			if result.Quality != want || *result.TTFTMs != 40 || *result.MaxGapMs != 70 {
				t.Fatal(result)
			}
		}
		tr.Deltas[1].AtMs = 1
		if _, err = s.Replay(t.Context(), tr); err != ErrInvalid {
			t.Fatal(err)
		}
	}
	n, err := s.Pending(t.Context())
	must(t, err)
	if n != 9 {
		t.Fatal(n)
	}
}

func TestCapacityAndGaps(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "state.db")
	s, err := Open(path)
	must(t, err)
	q, err := s.Queue(ctx)
	must(t, err)
	if q.MaxPending != 10000 || q.Rejected != 0 || q.PendingBytes != 0 {
		t.Fatal(q)
	}
	if err = s.SetMaxPending(ctx, 0); err != ErrInvalid {
		t.Fatal(err)
	}
	must(t, s.SetMaxPending(ctx, 2))
	f := fixtures(t)
	must(t, s.Record(ctx, f[0]))
	// Duplicate is already present. Both new events are rejected as a unit.
	if err = s.record(ctx, f); err != ErrFull {
		t.Fatal(err)
	}
	must(t, s.Close())
	s, err = Open(path)
	must(t, err)
	defer s.Close()
	q, err = s.Queue(ctx)
	must(t, err)
	if q.Pending != 1 || q.PendingBytes <= 0 || q.MaxPending != 2 || q.Rejected != 2 || q.FirstRejected == nil || q.LastRejected == nil {
		t.Fatal(q)
	}
	must(t, s.Record(ctx, f[1]))
	must(t, s.SetMaxPending(ctx, 1))
	must(t, s.Record(ctx, f[0]))
	if err = s.Record(ctx, f[2]); err != ErrFull {
		t.Fatal(err)
	}
	q, err = s.Queue(ctx)
	must(t, err)
	if q.Pending != 2 || q.Rejected != 3 {
		t.Fatal(q)
	}
	n, err := s.flush(ctx, 2, func(context.Context, []message) error { return nil })
	must(t, err)
	if n != 2 {
		t.Fatal(n)
	}
	must(t, s.Record(ctx, f[2]))
	q, err = s.Queue(ctx)
	must(t, err)
	if q.Pending != 1 || q.Rejected != 3 {
		t.Fatal(q)
	}
	sum, err := s.Summary(ctx)
	must(t, err)
	if sum.Items[0].Passed != 1 || sum.Items[0].Calls != 1 {
		t.Fatal(sum)
	}
}

func TestExportAfterRejectedBatch(t *testing.T) {
	s := tempStore(t)
	ctx := t.Context()
	must(t, s.SetMaxPending(ctx, 1))
	if err := s.RecordBatch(ctx, fixtures(t)[:2]...); !errors.Is(err, ErrFull) {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "summary.json")
	must(t, s.Export(ctx, p))
	if _, err := os.Stat(p + ".incomplete"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(p)
	must(t, err)
	if string(data) != "{\"items\":[]}\n" {
		t.Fatalf("changed on-disk summary: %s", data)
	}
	// A successful export from a second producer cannot erase this warning.
	must(t, tempStore(t).Export(ctx, p))
	_, err = os.Stat(p + ".incomplete")
	must(t, err)
}
