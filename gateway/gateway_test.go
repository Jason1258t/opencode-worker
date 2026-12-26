package gateway

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLibrary(t *testing.T) {
	ctx := t.Context()
	var calls atomic.Int32
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" || r.Method != "GET" || r.Header.Get("Authorization") != "Bearer never-store" {
			t.Error("wrong catalog request")
		}
		calls.Add(1)
		io.WriteString(w, `{"data":[{"id":"local"}]}`)
	}))
	defer mock.Close()
	p := filepath.Join(t.TempDir(), "library.db")
	l, e := Open(p)
	if e != nil {
		t.Fatal(e)
	}
	f := Fields{Name: "Default", Format: Chat, BaseURL: mock.URL + "/v1", Model: "local", KeyRef: "env:FS_TEST"}
	c, e := l.Change(ctx, "a", "create", "a", f, false)
	if e != nil || c.Revision != 1 {
		t.Fatal(e, c)
	}
	l.Close()
	l, e = Open(p)
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	t.Setenv("FS_TEST", "never-store")
	t.Setenv("FS_TEST_BASE_URL", "https://example.invalid/v1")
	r, e := l.Test(ctx, "a", 1)
	if e != nil || r.OK || calls.Load() != 0 {
		t.Fatal("unbound key")
	}
	t.Setenv("FS_TEST_BASE_URL", f.BaseURL)
	r, e = l.Test(ctx, "a", 1)
	if e != nil || !r.OK || calls.Load() != 1 {
		t.Fatal(r, e)
	}
	if _, e = l.Select(ctx, "opencode", []string{"a"}); e == nil {
		t.Fatal("disabled route")
	}
	f.Enabled = true
	f.Revision = 1
	if _, e = l.Change(ctx, "a", "create", "a", f, false); !errors.Is(e, ErrReuse) {
		t.Fatal(e)
	}
	for range 2 {
		c, e = l.Change(ctx, "a", "enable", "a", f, false)
		if e != nil || c.Revision != 2 {
			t.Fatal(c, e)
		}
	}
	if _, e = l.Change(ctx, "a", "stale", "a", f, false); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	if _, e = l.Select(ctx, "codex", []string{"a"}); e == nil {
		t.Fatal("wrong wire format")
	}
	if _, e = l.Select(ctx, "opencode", []string{"a"}); e != nil {
		t.Fatal(e)
	}
	if _, e = l.Change(ctx, "a", "delete", "a", Fields{Revision: 2}, true); e != nil {
		t.Fatal(e)
	}
	f.Revision = 0
	if c, e = l.Change(ctx, "a", "new", "a", f, false); e != nil || c.Revision != 4 {
		t.Fatal("ABA revision", e)
	}
	raw, _ := os.ReadFile(p)
	if strings.Contains(string(raw), "never-store") {
		t.Fatal("persisted credential")
	}
}
func TestBoundedRelay(t *testing.T) {
	var posts atomic.Int32
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer upstream" || r.Header.Get("Cookie") != "" {
			t.Error("bad forwarding")
		}
		posts.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Привет\"}}]}\n\n")
	}))
	defer mock.Close()
	c := Connection{ID: "a", Fields: Fields{Name: "A", Model: "allowed", BaseURL: mock.URL + "/v1", Format: Chat, KeyRef: "env:FS_TEST", Enabled: true}}
	t.Setenv("FS_TEST", "upstream")
	t.Setenv("FS_TEST_BASE_URL", c.BaseURL)
	observations := make(chan Observation, 2)
	srv, e := Start(t.Context(), c, 1, func(o Observation) { observations <- o })
	if e != nil {
		t.Fatal(e)
	}
	defer srv.Close()
	post := func(key, model string, expected int) {
		req, _ := http.NewRequest("POST", srv.BaseURL+"/chat/completions", strings.NewReader(`{"model":"`+model+`"}`))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Cookie", "must-not-forward")
		res, e := http.DefaultClient.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer res.Body.Close()
		io.Copy(io.Discard, res.Body)
		if res.StatusCode != expected {
			t.Fatal(res.StatusCode, expected)
		}
	}
	post("wrong", "allowed", 401)
	post(srv.Token, "other", 400)
	post(srv.Token, "allowed", 200)
	post(srv.Token, "allowed", 409)
	o := <-observations
	if posts.Load() != 1 || o.Outcome != "unknown" || o.TTFTMs == nil || o.OutputTokens != nil {
		t.Fatal(o)
	}
}
func TestEventFragments(t *testing.T) {
	o := Observation{Outcome: "unknown"}
	m := meter{obs: &o, format: Messages}
	for _, b := range []byte("data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"✦\"}}\r\n\r\ndata: {\"type\":\"message_stop\",\"usage\":{\"output_tokens\":3}}\n\n") {
		m.feed([]byte{b}, true)
	}
	m.finish(true)
	if o.Outcome != "success" || o.TTFTMs == nil || o.OutputTokens == nil || *o.OutputTokens != 3 {
		t.Fatal(o)
	}
}

func TestOnlyFirstExplicitRejectionCanFailOver(t *testing.T) {
	for _, tc := range []struct {
		name                       string
		status, limit, want, calls int
		continued                  bool
	}{
		{"first", 429, 2, 200, 2, false}, {"unknown", 502, 2, 502, 1, false}, {"limit", 429, 1, 429, 1, false}, {"continuation", 429, 2, 429, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var posts atomic.Int32
			mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				posts.Add(1)
				b, _ := io.ReadAll(r.Body)
				if strings.Contains(string(b), `"model":"primary"`) {
					w.WriteHeader(tc.status)
					return
				}
				if !strings.Contains(string(b), `"model":"backup"`) {
					t.Error("wrong backup")
				}
				w.Header().Set("Content-Type", "application/json")
				io.WriteString(w, `{"choices":[]}`)
			}))
			defer mock.Close()
			list := []Connection{}
			for _, id := range []string{"primary", "backup"} {
				list = append(list, Connection{ID: id, Fields: Fields{Name: id, Format: Chat, KeyRef: "env:FS_TEST", Model: id, BaseURL: mock.URL + "/v1", Enabled: true}})
			}
			t.Setenv("FS_TEST", "fixture")
			t.Setenv("FS_TEST_BASE_URL", mock.URL+"/v1")
			obs := make(chan Observation, 2)
			srv, e := StartRoutes(t.Context(), list, int64(tc.limit), func(o Observation) { obs <- o })
			if e != nil {
				t.Fatal(e)
			}
			defer srv.Close()
			body := `{"model":"primary"}`
			if tc.continued {
				body = `{"model":"primary","previous_response_id":"prev"}`
			}
			req, _ := http.NewRequest("POST", srv.BaseURL+"/chat/completions", strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+srv.Token)
			res, e := http.DefaultClient.Do(req)
			if e != nil {
				t.Fatal(e)
			}
			defer res.Body.Close()
			io.Copy(io.Discard, res.Body)
			if res.StatusCode != tc.want || int(posts.Load()) != tc.calls {
				t.Fatal(res.StatusCode, posts.Load())
			}
			one := <-obs
			if one.HTTPStatus != tc.status {
				t.Fatal(one)
			}
			if tc.want != 200 {
				retry, _ := http.NewRequest("POST", srv.BaseURL+"/chat/completions", strings.NewReader(body))
				retry.Header.Set("Authorization", "Bearer "+srv.Token)
				again, err := http.DefaultClient.Do(retry)
				if err != nil {
					t.Fatal(err)
				}
				again.Body.Close()
				if again.StatusCode != 409 || int(posts.Load()) != tc.calls {
					t.Fatal("CLI retried an unresolved request")
				}
			}
			if one.Model != "primary" || one.Outcome != "error" {
				t.Fatal(one)
			}
			if tc.calls == 2 {
				two := <-obs
				if two.Model != "backup" || two.Outcome != "success" || one.RequestID != two.RequestID || one.CallID == two.CallID {
					t.Fatal(two)
				}
			}
		})
	}
}

func TestBudgetStopOnlyAfterDeniedCall(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	var posts atomic.Int32
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {}\n\ndata: [DONE]\n\n")
	}))
	defer mock.Close()
	c := egressConnection(t, "primary", mock.URL+"/v1")
	var obs []Observation
	stops := 0
	r, err := StartRoutesWithBudgetStop(t.Context(), []Connection{c}, 1, func(o Observation) { obs = append(obs, o) }, func() { stops++ })
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if relayCall(r) != 200 || stops != 0 || len(obs) != 1 || obs[0].Outcome != "success" {
		t.Fatal("last permitted reply must complete without cancellation", stops, obs)
	}
	req := httptest.NewRequest("POST", r.BaseURL+"/chat/completions", strings.NewReader(`{"model":"primary"}`))
	reply := httptest.NewRecorder()
	r.server.Handler.ServeHTTP(reply, req)
	if reply.Code != 401 || stops != 0 {
		t.Fatal("unauthenticated request stopped the CLI", reply.Code, stops)
	}
	if relayCall(r) != 429 || stops != 1 || relayCall(r) != 409 || stops != 1 || posts.Load() != 1 || len(obs) != 1 {
		t.Fatal("local denial must stop once without another call or observation", stops, posts.Load(), obs)
	}
}

func TestNoReplayAfterEffectOrPartialReason(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	for _, scenario := range []string{"after-effect", "partial-429", "partial-206", "malformed-sse", "escaped-tool"} {
		t.Run(scenario, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := calls.Add(1)
				if r.Header.Get("Authorization") != "Bearer primary-private" {
					t.Error("unsafe fallback")
				}
				w.Header().Set("Content-Type", "application/json")
				switch scenario {
				case "after-effect":
					if n == 1 {
						io.WriteString(w, `{"choices":[{"message":{"tool_calls":[{"id":"one"}]}}]}`)
						return
					}
				case "partial-429":
					w.Header().Set("Content-Length", "10")
					w.WriteHeader(429)
					io.WriteString(w, "bad")
					return
				case "partial-206":
					w.WriteHeader(206)
					io.WriteString(w, `{"choices":[]}`)
					return
				case "malformed-sse":
					w.Header().Set("Content-Type", "text/event-stream")
					io.WriteString(w, "data: {\n\ndata: [DONE]\n\n")
					return
				}
				w.WriteHeader(429)
			}))
			defer server.Close()
			plan := []Connection{egressConnection(t, "primary", server.URL+"/v1"), egressConnection(t, "backup", server.URL+"/v1")}
			var last Observation
			r, err := StartRoutes(t.Context(), plan, 4, func(o Observation) { last = o })
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			want := int32(1)
			switch scenario {
			case "after-effect":
				if relayCall(r) != 200 || last.Outcome != "success" {
					t.Fatal("first call failed", last)
				}
				want++
				if relayCall(r) != 429 || last.Outcome != "error" {
					t.Fatal(last)
				}
			case "escaped-tool":
				req := httptest.NewRequest("POST", r.BaseURL+"/chat/completions", strings.NewReader(`{"model":"primary","input":[{"type":"function_call_\u006futput"}]}`))
				req.Header.Set("Authorization", "Bearer "+r.Token)
				r.server.Handler.ServeHTTP(httptest.NewRecorder(), req)
				if last.Outcome != "error" {
					t.Fatal(last)
				}
			default:
				relayCall(r)
				if last.Outcome != "unknown" {
					t.Fatal(last)
				}
			}
			if relayCall(r) != 409 || calls.Load() != want {
				t.Fatal("unexpected replay", calls.Load())
			}
		})
	}
}
