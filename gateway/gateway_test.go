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
	post(srv.Token, "allowed", 429)
	o := <-observations
	if posts.Load() != 1 || o.Outcome != "unknown" || o.TTFTMs == nil || o.OutputTokens != nil {
		t.Fatal(o)
	}
}
func TestEventFragments(t *testing.T) {
	o := Observation{Outcome: "unknown"}
	m := meter{obs: &o}
	for _, b := range []byte("data: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"✦\"}}\r\n\r\ndata: {\"type\":\"message_stop\",\"usage\":{\"output_tokens\":3}}\n\n") {
		m.feed([]byte{b}, true)
	}
	m.finish(true)
	if o.Outcome != "success" || o.TTFTMs == nil || o.OutputTokens == nil || *o.OutputTokens != 3 {
		t.Fatal(o)
	}
}
