package backend

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"

	"forge.local/backend/demo"
	"forge.local/gateway"
)

func TestProbeLostResponse(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	var calls atomic.Int32
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/v1/models" {
			t.Error("unexpected provider request")
		}
		if calls.Add(1) == 1 {
			io.WriteString(w, `{"data":[{"id":"tiny"}]}`)
			return
		}
		w.WriteHeader(429)
	}))
	defer catalog.Close()
	t.Setenv("FS_PROBE_FIXTURE", "fixture-only")
	t.Setenv("FS_PROBE_FIXTURE_BASE_URL", catalog.URL+"/v1")
	path := filepath.Join(t.TempDir(), "catalog.db")
	cfg := baseConfig(t)
	var revoked atomic.Bool
	cfg.Allow = func(actor string, a Access) bool {
		return !revoked.Load() && (actor == "owner" || actor == "other") && (a.Operation == "testConnection" || a.Operation == "listConnections")
	}
	d := demo.NewTasks()
	open := func() (*Server, *gateway.Library) {
		lib, err := OpenConnections(path)
		must(t, err)
		cfg.Modules.Library = lib
		s, err := New(cfg, d, d)
		must(t, err)
		return s, lib
	}
	s, lib := open()
	f := gateway.Fields{Name: "Profile", Format: gateway.Chat, Model: "tiny", Enabled: true, BaseURL: catalog.URL + "/v1", KeyRef: "env:FS_PROBE_FIXTURE"}
	c, err := lib.Change(t.Context(), "owner", "create", "local", f, false)
	must(t, err)
	const endpoint = "/connections/local/test"
	input := object{"revision": 1}
	// Abort the HTTP connection after the handler has committed both writes.
	lost := make(chan *httptest.ResponseRecorder, 1)
	handler := s.Panel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, r)
		lost <- result
		panic(http.ErrAbortHandler)
	}))
	_, _, err = (panelClient{t, server.URL + "/api/v1"}).call("owner", origin, "POST", endpoint, "probe", "", input)
	server.Close()
	must(t, s.Close())
	must(t, lib.Close())
	if err == nil || calls.Load() != 1 || len(lost) != 1 {
		t.Fatal("missing response loss", err, calls.Load())
	}
	first := <-lost
	if first.Code != 200 {
		t.Fatal(first.Code)
	}
	s, lib = open()
	defer lib.Close()
	defer s.Close()
	p := panel(t, s)
	replay := func() {
		t.Helper()
		code, data, err := p.call("owner", origin, "POST", endpoint, "probe", "", input)
		must(t, err)
		if code != 200 || !bytes.Equal(data, first.Body.Bytes()) {
			t.Fatalf("did not return original receipt, status %d, requests %d", code, calls.Load())
		}
	}
	replay()
	for _, v := range []struct {
		path, key string
		body      object
	}{
		{endpoint, "probe", object{"revision": 2}},
		{"/connections/missing/test", "probe", input},
		{endpoint, "create", input},
	} {
		if out := p.post(v.path, v.key, v.body, 409, ""); out["code"] != "idempotency_conflict" {
			t.Fatal(out)
		}
	}
	revoked.Store(true)
	p.post(endpoint, "probe", input, 403, "")
	revoked.Store(false)
	if calls.Load() != 1 {
		t.Fatal("replayed provider request", calls.Load())
	}
	code, data, err := p.call("other", origin, "POST", endpoint, "probe", "", input)
	must(t, err)
	out, err := decode(data, "ProbeResult")
	must(t, err)
	if code != 200 || out["detail"] != "rate_limited" {
		t.Fatal(code, out)
	}
	replay()
	matrix := p.get("/model-matrix", "ModelMatrix")["items"].([]any)
	if len(matrix) != 1 || matrix[0].(object)["status"] != "unavailable" {
		t.Fatal("old result refreshed health", matrix)
	}
	c.Model = "changed"
	_, err = lib.Change(t.Context(), "owner", "edit", c.ID, c.Fields, false)
	must(t, err)
	replay()
	p.post(endpoint, "fresh", input, 412, "")
	if calls.Load() != 2 {
		t.Fatal("unexpected catalog requests", calls.Load())
	}
}
