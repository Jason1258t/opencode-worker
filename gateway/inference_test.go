package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestInferenceSwitchAfterRestart(t *testing.T) {
	setRoutes(t, map[string]string{})
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "library.db")
	var primary, backup atomic.Int32
	model := func(name string, calls *atomic.Int32, partial bool) *httptest.Server {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			var body struct{ Model string }
			if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" || json.NewDecoder(r.Body).Decode(&body) != nil ||
				body.Model != name || r.Header.Get("Authorization") != "Bearer "+name+"-private" {
				t.Error("wrong target, credentials or implicit probe")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"private-response\"}}]}\n\n")
			if !partial {
				io.WriteString(w, "data: [DONE]\n\n")
			}
		}))
		t.Cleanup(s.Close)
		return s
	}
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if l != nil {
			l.Close()
		}
	}()
	ids := []string{"primary", "backup"}
	for i, server := range []*httptest.Server{model(ids[0], &primary, true), model(ids[1], &backup, false)} {
		c := egressConnection(t, ids[i], server.URL+"/v1")
		if _, err := l.Change(ctx, "owner", c.ID, c.ID, c.Fields, false); err != nil {
			t.Fatal(err)
		}
	}
	route := Route{ID: "writer", Harness: "opencode", Connections: ids, MaxCalls: 2, TimeoutSeconds: 30, FallbackOnLimit: true}
	if _, err := l.ChangeRoute(ctx, "owner", "approve", route, false); err != nil {
		t.Fatal(err)
	}
	launch := func(want string, retry bool) Observation {
		t.Helper()
		r, plan, err := l.ResolveRoute(ctx, route.ID)
		if err != nil || len(plan) == 0 || plan[0].ID != want {
			t.Fatal("wrong saved plan", err)
		}
		ch := make(chan Observation, 2)
		relay, err := StartRoutes(ctx, plan, r.MaxCalls, func(o Observation) {
			if err := l.RecordInference(ctx, r.Harness, o); err != nil {
				t.Error(err)
			}
			ch <- o
		})
		if err != nil {
			t.Fatal(err)
		}
		post := func(wantCode int) {
			req, err := http.NewRequestWithContext(ctx, "POST", relay.BaseURL+"/chat/completions", strings.NewReader(`{"model":"`+want+`","stream":true,"input":"private-prompt"}`))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer "+relay.Token)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if _, err := io.Copy(io.Discard, resp.Body); err != nil || resp.StatusCode != wantCode {
				t.Fatal(resp.StatusCode, err)
			}
		}
		post(200)
		if retry {
			post(409)
		}
		relay.Close()
		if len(ch) != 1 {
			t.Fatal("unexpected physical calls", len(ch))
		}
		return <-ch
	}
	late := launch("primary", true)
	if late.Outcome != "unknown" || late.reason != "" || primary.Load() != 1 || backup.Load() != 0 {
		t.Fatal("partial stream replayed or assigned an unobserved cause")
	}
	if err = l.Close(); err != nil {
		t.Fatal(err)
	}
	l, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	selectID := func(harness, want string) {
		t.Helper()
		c, err := l.Select(ctx, harness, ids)
		if err != nil || c.ID != want {
			t.Fatal(harness, c.ID, want, err)
		}
	}
	selectID("deepseek", "primary")
	selectID("opencode", "backup")
	if _, err := l.Select(ctx, "opencode", ids[:1]); err == nil {
		t.Fatal("unapproved reserve or bypassed exclusion")
	}
	if launch("backup", false).Outcome != "success" || primary.Load() != 1 || backup.Load() != 1 {
		t.Fatal("wrong model after restart")
	}
	rows, err := l.ModelMatrix(ctx)
	if err != nil || len(rows) != 2 || len(rows[1].Inference) != 1 || len(rows[0].Inference) != 1 ||
		rows[1].ConnectionID != "primary" || rows[1].Status != "unknown" || rows[1].Inference[0].Status != "unknown" || rows[1].Inference[0].RetryAfter == nil ||
		rows[0].Inference[0].Status != "success" || rows[0].Inference[0].RetryAfter != nil {
		t.Fatal(rows, err)
	}
	t.Logf("first launch primary=%d (partial SSE), new launch backup=%d (complete SSE)", primary.Load(), backup.Load())
	if _, err := l.db.Exec("UPDATE fs_inference SET observed=? WHERE id='primary'", time.Now().Add(-2*time.Minute).UnixNano()); err != nil {
		t.Fatal(err)
	}
	selectID("opencode", "primary")
	rows, err = l.ModelMatrix(ctx)
	if err != nil || len(rows[1].Inference) != 1 || rows[1].Inference[0].RetryAfter != nil {
		t.Fatal(rows, err)
	}
	c, err := l.Get(ctx, "primary")
	if err != nil {
		t.Fatal(err)
	}
	c.Model = "replacement"
	if _, err := l.Change(ctx, "owner", "edit", c.ID, c.Fields, false); err != nil {
		t.Fatal(err)
	}
	if err := l.RecordInference(ctx, "opencode", late); err != nil {
		t.Fatal(err)
	}
	selectID("opencode", "primary")
	rows, err = l.ModelMatrix(ctx)
	if err != nil || len(rows[1].Inference) != 0 {
		t.Fatal(rows, err)
	}
	if _, _, err := l.ResolveRoute(ctx, route.ID); !errors.Is(err, ErrChanged) {
		t.Fatal("pin bypass", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil || bytes.Contains(raw, []byte("private-prompt")) || bytes.Contains(raw, []byte("private-response")) || bytes.Contains(raw, []byte("primary-private")) {
		t.Fatal("unexpected library contents", err)
	}
}

func TestInferenceDelay(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	for header, want := range map[string]time.Duration{
		"99": 99 * time.Second, "18446744073709551615": 5 * time.Minute,
		"": time.Minute, "-1": time.Minute, "0": time.Minute, "private": time.Minute,
		now.Add(2 * time.Minute).Format(http.TimeFormat): 2 * time.Minute,
		now.Add(time.Hour).Format(http.TimeFormat):       5 * time.Minute,
		now.Add(-time.Hour).Format(http.TimeFormat):      time.Minute,
	} {
		if got := retryDelay(now, header); got != want {
			t.Errorf("%s: %v, want %v", header, got, want)
		}
	}
}

func TestInferenceScopeAndOrdering(t *testing.T) {
	ctx := t.Context()
	l, err := Open(filepath.Join(t.TempDir(), "observations.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	c := egressConnection(t, "a", "https://model.invalid/v1")
	c, err = l.Change(ctx, "owner", "create", c.ID, c.Fields, false)
	if err != nil {
		t.Fatal(err)
	}
	o := Observation{Model: c.Model, ConnectionID: c.ID, Outcome: "error", HTTPStatus: 429}
	o.complete(c, "300")
	older := o
	older.Outcome = "success"
	older.delay = 0
	older.observed = older.observed.Add(-time.Second)
	for _, obs := range []Observation{o, older, o} {
		if err := l.RecordInference(ctx, "opencode", obs); err != nil {
			t.Fatal(err)
		}
	}
	if err := l.RecordInference(ctx, "deepseek", older); err != nil {
		t.Fatal(err)
	}
	if err := l.RecordInference(ctx, "codex", o); !errors.Is(err, ErrInvalid) {
		t.Fatal("incompatible harness", err)
	}
	other := c
	other.KeyRef = "env:OTHER"
	wrong := o
	wrong.complete(other, "300")
	if err := l.RecordInference(ctx, "opencode", wrong); !errors.Is(err, ErrInvalid) {
		t.Fatal("wrong exact target", err)
	}
	rows, err := l.ModelMatrix(ctx)
	if err != nil || len(rows) != 1 || len(rows[0].Inference) != 2 || rows[0].Inference[0].Harness != "deepseek" ||
		rows[0].Inference[1].Status != "error" || rows[0].Inference[1].Reason != "http_429" || rows[0].Inference[1].RetryAfter == nil {
		t.Fatal(rows, err)
	}
	// Never present an arbitrary stored string or carry forward a previous
	// writer's reason after a legacy update that only touches fs_inference.
	for _, q := range []string{
		"UPDATE fs_inference_reason SET reason='provider-private'",
		"UPDATE fs_inference_reason SET reason='http_429'; UPDATE fs_inference SET observed=observed-1",
		"DELETE FROM fs_inference_reason",
	} {
		if _, err := l.db.Exec(q); err != nil {
			t.Fatal(err)
		}
		rows, err = l.ModelMatrix(ctx)
		if err != nil || len(rows[0].Inference) != 2 || rows[0].Inference[1].Reason != "" || rows[0].Inference[1].Status != "error" {
			t.Fatal("unconfirmed reason or lost legacy status", rows, err)
		}
	}
	for _, statement := range []string{
		"UPDATE fs_inference SET target=zeroblob(32)",
		"UPDATE fs_inference SET status='private'",
		"UPDATE fs_inference SET delay=9223372036854775807",
		"UPDATE fs_inference SET observed=9223372036854775807",
		"UPDATE fs_inference SET harness='private-'||harness",
	} {
		if _, err := l.db.Exec(statement); err != nil {
			t.Fatal(err)
		}
		rows, err := l.ModelMatrix(ctx)
		if err != nil || len(rows[0].Inference) != 0 {
			t.Fatal("invalid observation exposed", rows, err)
		}
		if _, err := l.Select(ctx, "opencode", []string{c.ID}); err != nil {
			t.Fatal(err)
		}
		if _, err := l.db.Exec("DELETE FROM fs_inference"); err != nil {
			t.Fatal(err)
		}
		if err := l.RecordInference(ctx, "opencode", o); err != nil {
			t.Fatal(err)
		}
	}
}

func TestListedPlan(t *testing.T) {
	setRoutes(t, map[string]string{})
	ctx := t.Context()
	var gets atomic.Int32
	var empty atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/v1/models" {
			t.Error("expected catalog only")
		}
		gets.Add(1)
		if empty.Load() {
			io.WriteString(w, `{"data":[]}`)
			return
		}
		io.WriteString(w, `{"data":[{"id":"backup"}]}`)
	}))
	defer srv.Close()
	l, e := Open(filepath.Join(t.TempDir(), "library.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	ids := []string{"primary", "backup", "third"}
	for _, id := range ids {
		c := egressConnection(t, id, srv.URL+"/v1")
		if _, e = l.Change(ctx, "owner", id, id, c.Fields, false); e != nil {
			t.Fatal(e)
		}
	}
	r, e := l.ChangeRoute(ctx, "owner", "approve", Route{ID: "writer", Harness: "opencode", Connections: ids, MaxCalls: 1, TimeoutSeconds: 30}, false)
	if e != nil {
		t.Fatal(e)
	}
	plan, e := l.ListedPlan(ctx, r)
	if e != nil || len(plan) != 1 || plan[0].ID != "backup" || gets.Load() != 2 {
		t.Fatal(plan, e, gets.Load())
	}
	empty.Store(true)
	if _, e = l.ListedPlan(ctx, r); e == nil {
		t.Fatal("empty catalog accepted")
	}
	if gets.Load() != 4 {
		t.Fatal("expected to skip fresh negative primary", gets.Load())
	}
}

func TestListedPlanSlowPrimaryAndRouteEdit(t *testing.T) {
	setRoutes(t, map[string]string{})
	ctx := t.Context()
	l, err := Open(filepath.Join(t.TempDir(), "library.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	ids := []string{"slow", "backup"}
	r := Route{ID: "writer", Harness: "opencode", Connections: ids, MaxCalls: 1, TimeoutSeconds: 30}
	var edit atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") == "Bearer slow-private" {
			select {
			case <-req.Context().Done():
			case <-time.After(4 * time.Second):
				t.Error("unbounded wait")
			}
			return
		}
		if edit.Load() {
			if _, e := l.ChangeRoute(ctx, "owner", "edit", r, false); e != nil {
				t.Error(e)
			}
		}
		io.WriteString(w, `{"data":[{"id":"backup"}]}`)
	}))
	defer srv.Close()
	for _, id := range ids {
		c := egressConnection(t, id, srv.URL+"/v1")
		if _, err = l.Change(ctx, "owner", id, id, c.Fields, false); err != nil {
			t.Fatal(err)
		}
	}
	r, err = l.ChangeRoute(ctx, "owner", "approve", r, false)
	if err != nil {
		t.Fatal(err)
	}
	list := func() ([]Connection, error) {
		limited, stop := context.WithTimeout(ctx, 1500*time.Millisecond)
		defer stop()
		return l.ListedPlan(limited, r)
	}
	plan, err := list()
	if err != nil || len(plan) != 1 || plan[0].ID != "backup" {
		t.Fatal(plan, err)
	}
	edit.Store(true)
	if _, err = list(); !errors.Is(err, ErrChanged) {
		t.Fatal("route edit accepted", err)
	}
}
