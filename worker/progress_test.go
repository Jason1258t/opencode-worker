package worker

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/internal/runner"
)

func sessionProgress(t *testing.T, w *Worker, id string) []Object {
	t.Helper()
	ctx := t.Context()
	value, err := w.Local(ctx, Request{Version: 1, WorkerID: "home", Op: "session tail", Args: []string{id}})
	must(t, err)
	session := value.(Object)
	if resumed := session["resumable"].(*bool); resumed == nil || *resumed {
		t.Fatal("contractor has no resume capability")
	}
	frames, err := w.Snapshot(ctx)
	must(t, err)
	for _, frame := range frames {
		if frame.Type == "session.upsert" && reflect.DeepEqual(frame.Value, session) {
			return session["lines"].([]Object)
		}
	}
	t.Fatal("snapshot differs from local session")
	return nil
}

// The actual harness writes a canary to both output streams. The public
// history must contain the trusted phase messages only, also after restart.
func TestProgressGitReplay(t *testing.T) {
	f, repo := queuedDelivery(t)
	dir := filepath.Dir(repo)
	profile := filepath.Join(dir, "contractor.yaml")
	data, err := os.ReadFile(profile)
	must(t, err)
	const canary = "SECRET_OUTPUT_CANARY"
	script := filepath.Join(dir, "harness")
	must(t, os.WriteFile(script, []byte("#!/bin/sh\necho "+canary+"\necho "+canary+" >&2\necho ACCEPT >answer.txt\n"), 0700))
	must(t, os.WriteFile(profile, []byte(strings.Replace(string(data), "argv: [/usr/bin/tee, -a, answer.txt]", "argv: ["+script+"]", 1)), 0600))
	gate := testGate{"gate", func(ctx context.Context, _ [4]string) ([]st.Receipt, error) { <-ctx.Done(); return nil, ctx.Err() }}
	f.open(t, gate)
	a := f.until(t, "delivering")
	lines := sessionProgress(t, f.w, a.SessionID)
	want := []string{"allocated", "checkout", "harness", "package", "verify", "result"}
	if len(lines) != len(want) {
		t.Fatalf("expected %d progress events, got %d", len(want), len(lines))
	}
	last := time.Time{}
	for i, line := range lines {
		at := line["at"].(time.Time)
		text := line["text"].(string)
		if line["eventId"] != want[i] || at.IsZero() || at.Before(last) || line["phase"] != "complete" || line["kind"] != "status" || strings.Contains(text, canary) || strings.Contains(text, dir) || strings.Contains(text, "ACCEPT") {
			t.Fatalf("unexpected stage %d", i)
		}
		last = at
	}
	if last != a.Ended || !strings.Contains(lines[len(lines)-1]["text"].(string), "квитанциях") {
		t.Fatal("missing verification boundary")
	}
	events, _, err := f.w.ports.Logs.Read(t.Context(), "site", a.Claim.AttemptID, "", 100)
	must(t, err)
	if len(events) != 2 || events[0].EventID != "start" || events[1].EventID != "end" {
		t.Fatal("analytics boundaries changed")
	}
	f.open(t, gate)
	if !reflect.DeepEqual(lines, sessionProgress(t, f.w, a.SessionID)) {
		t.Fatal("recovered a different history")
	}
}

func TestProgressLiveAndInterrupted(t *testing.T) {
	store := &viewStore{before: func(string) {}}
	w := viewFixture(t, store)
	a := w.durable.Attempts[0]
	a.Git = &gitJob{}
	a.Stage, a.Status, a.ReportID = "running", "running", ""
	job := &process{progress: make(chan observation, runner.StageCount)}
	w.supervisor.jobs["a"] = job
	defer delete(w.supervisor.jobs, "a")
	before := w.Status().Revision
	job.observe(runner.Checkout)
	job.observe(runner.Harness)
	job.observe(runner.Harness)
	job.observe(runner.StageCount)
	must(t, w.supervisor.poll(w, a))
	lines := sessionProgress(t, w, a.SessionID)
	if w.Status().Revision <= before || len(lines) != 2 || lines[1]["eventId"] != "harness" {
		t.Fatal("missing live stage")
	}
	must(t, w.supervisor.poll(w, a))
	if !reflect.DeepEqual(lines, sessionProgress(t, w, a.SessionID)) {
		t.Fatal("idle poll advanced progress")
	}
	delete(w.supervisor.jobs, "a")
	must(t, w.supervisor.poll(w, a))
	lines = sessionProgress(t, w, a.SessionID)
	if len(lines) != 3 || lines[2]["phase"] != "failed" || !strings.Contains(lines[2]["text"].(string), "attempt inspect") || a.Status != "unknown" || a.Stage != "interrupted" {
		t.Fatal("missing reconciliation instruction")
	}
}

type lostProgress struct {
	st.SessionStorage
	calls int
}

func (s *lostProgress) Upsert(ctx context.Context, line st.Line) error {
	s.calls++
	if err := s.SessionStorage.Upsert(ctx, line); err != nil {
		return err
	}
	return ts.ErrUnknown
}

func TestProgressLostReply(t *testing.T) {
	ctx := t.Context()
	w, err := Open(ctx, demoFixture(t, t.TempDir()), Ports{})
	must(t, err)
	defer w.Close()
	adapter := &lostProgress{SessionStorage: w.ports.Sessions}
	w.ports.Sessions = adapter
	const secret = "SECRET_CANARY"
	a := &attempt{Claim: ts.Claim{Key: ts.Key{ProjectID: "site", TaskID: "task"}, AttemptID: "a", WorkerID: "home"}, Started: time.Now().UTC(), Git: &gitJob{Fence: secret, Commit: secret, Isolation: secret}}
	if err = a.prepare(ctx, w); !errors.Is(err, ts.ErrUnknown) {
		t.Fatal(err)
	}
	must(t, a.prepare(ctx, w))
	if adapter.calls != 1 {
		t.Fatal("replayed committed Upsert")
	}
	a.SessionID = a.sessionID()
	a.Ended = time.Now().UTC()
	a.Git.Result.Reason = secret
	a.Outcome.Status = "failed"
	w.durable.Attempts = []*attempt{a}
	if err = a.record(ctx, w, true); !errors.Is(err, ts.ErrUnknown) {
		t.Fatal(err)
	}
	w.ports.Sessions = adapter.SessionStorage
	must(t, a.record(ctx, w, true))
	lines := sessionProgress(t, w, a.SessionID)
	events, _, err := w.ports.Logs.Read(ctx, "site", "a", "", 100)
	must(t, err)
	raw, err := json.Marshal([]any{events, lines})
	must(t, err)
	if len(events) != 2 || len(lines) != 2 || lines[1]["phase"] != "failed" || strings.Contains(string(raw), secret) {
		t.Fatal("duplicate, stale or unsafe progress")
	}
}

func TestProgressRejectsConflictingPosition(t *testing.T) {
	var p contractorProgress
	p.Stages[runner.Checkout] = time.Now().UTC()
	for _, line := range []st.Line{{Position: 3}, {Event: st.Event{EventID: "checkout"}}} {
		lines, err := p.merge([]st.Line{line})
		if !errors.Is(err, ErrForbidden) || lines != nil {
			t.Fatal("accepted conflicting position or event")
		}
	}
}

func TestProgressStopGuidance(t *testing.T) {
	var messages []string
	a := &attempt{Git: &gitJob{}}
	for _, reason := range []string{"checkout_failed", "contractor_failed", "unsafe_changes", "package_failed", "apply_failed", "verification_failed", "timeout_or_stop", "operator_reconciled", "unknown"} {
		a.Git.Result.Reason = reason
		msg := a.resultText()
		if slices.Contains(messages, msg) || strings.Count(msg, ".") < 2 {
			t.Fatalf("missing specific stop guidance for %s", reason)
		}
		messages = append(messages, msg)
	}
	a.Cancel = true
	a.Git.Result.Reason = "passed"
	if !strings.Contains(a.resultText(), "отмены") {
		t.Fatal("late process success concealed cancellation")
	}
}
