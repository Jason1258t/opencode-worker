package backend

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/backend/demo"
	"forge.local/gateway"
)

func TestModelMatrixAPI(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	const path = "/model-matrix"
	standalone(t).do("GET", path, "", "", nil, 503, "")
	var requests atomic.Int32
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method == "POST" && r.URL.Path == "/v1/responses" {
			w.Header().Set("Retry-After", "120")
			w.WriteHeader(429)
			io.WriteString(w, "provider-private")
			return
		}
		if r.Method != "GET" || r.URL.Path != "/v1/models" {
			t.Errorf("unexpected provider request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(400)
			return
		}
		io.WriteString(w, `{"data":[{"id":"tiny"}]}`)
	}))
	defer catalog.Close()
	t.Setenv("FS_MATRIX_LOCAL_TEST", "fixture-private")
	t.Setenv("FS_MATRIX_LOCAL_TEST_BASE_URL", catalog.URL+"/v1")
	cfg := baseConfig(t)
	lib, err := OpenConnections(filepath.Join(t.TempDir(), "matrix.db"))
	must(t, err)
	defer lib.Close()
	cfg.Modules.Library = lib
	cfg.Allow = func(actor string, a Access) bool {
		switch actor {
		case "owner":
			return a.Operation == "listConnections" || a.Operation == "testConnection"
		case "reader":
			return a.Operation == "listConnections" && (a.Connection == "" || a.Connection == "a")
		case "writer":
			return a.Operation == "saveConnection" || a.Operation == "getModelMatrix"
		}
		return false
	}
	d := demo.NewTasks()
	app, err := New(cfg, d, d)
	must(t, err)
	defer app.Close()
	p := panel(t, app)
	if len(p.get(path, "ModelMatrix")["items"].([]any)) != 0 {
		t.Fatal("expected empty matrix")
	}
	for _, id := range []string{"a", "b", "c"} {
		f := gateway.Fields{Name: "private-profile", Format: gateway.Responses, Model: "tiny", Enabled: id != "c", BaseURL: catalog.URL + "/v1", KeyRef: "env:FS_MATRIX_LOCAL_TEST"}
		_, err := lib.Change(t.Context(), "operator", id, id, f, false)
		must(t, err)
	}
	for _, tc := range []struct {
		actor, site string
		want        int
	}{
		{"", origin, 401}, {"writer", origin, 403}, {"owner", "https://other.invalid", 403},
	} {
		code, _, err := p.call(tc.actor, tc.site, "GET", path, "", "", nil)
		must(t, err)
		if code != tc.want {
			t.Fatal(tc, code)
		}
	}
	// The collection and the matrix must respect the same per-connection grants.
	all := p.get("/connections", "ConnectionPage")["items"].([]any)
	if len(all) != 3 || all[0].(object)["id"] != "a" {
		t.Fatal("owner should see all configured connections")
	}
	code, body, err := p.call("reader", origin, "GET", "/connections", "", "", nil)
	must(t, err)
	connections, err := decode(body, "ConnectionPage")
	must(t, err)
	if code != 200 || !reflect.DeepEqual(connections["items"], all[:1]) {
		t.Fatal("reader should only see the granted connection")
	}
	code, _, err = p.call("writer", origin, "GET", "/connections", "", "", nil)
	must(t, err)
	if code != 403 {
		t.Fatal("writer should not have collection access", code)
	}
	before := p.get(path, "ModelMatrix")["items"].([]any)
	if len(before) != 3 || before[0].(object)["observedAt"] != nil || before[0].(object)["status"] != "unknown" || requests.Load() != 0 {
		t.Fatal(before, requests.Load())
	}
	if v := p.post("/connections/a/test", "probe", object{"revision": 1}, 200, "ProbeResult"); v["ok"] != true {
		t.Fatal(v)
	}
	if _, ok := before[0].(object)["inference"]; ok {
		t.Fatal("unexpected inference before any model calls")
	}
	// The catalog and the actual inference may disagree. Route both through
	// real HTTP and check the schema as served to a restricted reader.
	for _, id := range []string{"a", "b"} {
		c, err := lib.Get(t.Context(), id)
		must(t, err)
		srv, err := gateway.Start(t.Context(), c, 1, func(o gateway.Observation) {
			if err := lib.RecordInference(t.Context(), "codex", o); err != nil {
				t.Error(err)
			}
		})
		must(t, err)
		req, err := http.NewRequestWithContext(t.Context(), "POST", srv.BaseURL+"/responses", bytes.NewBufferString(`{"model":"tiny","input":"prompt-private"}`))
		must(t, err)
		req.Header.Set("Authorization", "Bearer "+srv.Token)
		res, err := http.DefaultClient.Do(req)
		must(t, err)
		res.Body.Close()
		srv.Close()
		if res.StatusCode != 429 {
			t.Fatal(res.StatusCode)
		}
	}
	page := p.get(path, "ModelMatrix")
	for _, forbidden := range []string{"fixture-private", "private-profile", "prompt-private", "provider-private", "FS_MATRIX_LOCAL_TEST", catalog.URL, "keyRef", "baseUrl"} {
		if bytes.Contains(encode(page), []byte(forbidden)) {
			t.Fatal("private connection data in matrix")
		}
	}
	rows := page["items"].([]any)
	a, b, c := rows[0].(object), rows[1].(object), rows[2].(object)
	_, err = time.Parse(time.RFC3339, field(a, "observedAt"))
	must(t, err)
	if a["connectionId"] != "a" || a["status"] != "listed" || a["detail"] != "Модель есть в каталоге. Каталог не подтверждает генерацию или остаток квоты." || a["model"] != "tiny" ||
		!reflect.DeepEqual(a["harnesses"], []any{"opencode", "deepseek", "codex"}) ||
		b["status"] != "unknown" || b["observedAt"] != nil || c["status"] != "disabled" || c["enabled"] != false {
		t.Fatal(rows)
	}
	for _, row := range []object{a, b} {
		inference, ok := row["inference"].([]any)
		if !ok || len(inference) != 1 {
			t.Fatal(row)
		}
		item := inference[0].(object)
		at, err := time.Parse(time.RFC3339, field(item, "observedAt"))
		must(t, err)
		until, err := time.Parse(time.RFC3339, field(item, "retryAfter"))
		must(t, err)
		if len(item) != 5 || item["reason"] != "http_429" || item["harness"] != "codex" || item["status"] != "error" || until.Sub(at) != 120*time.Second {
			t.Fatal(item)
		}
	}
	code, body, err = p.call("reader", origin, "GET", path, "", "", nil)
	must(t, err)
	view, err := decode(body, "ModelMatrix")
	must(t, err)
	if code != 200 || !reflect.DeepEqual(view["items"], []any{a}) || requests.Load() != 3 {
		t.Fatal(code, view, requests.Load())
	}
}

func TestModelMatrixAfterHarnessDeadline(t *testing.T) {
	for _, reason := range []string{"deadline_exceeded", "canceled"} {
		t.Run(reason, func(t *testing.T) { checkFallbackTermination(t, reason) })
	}
}

func checkFallbackTermination(t *testing.T, reason string) {
	t.Setenv("FS_EGRESS_FILE", "")
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		n := calls.Add(1)
		if n == 1 && bytes.Contains(body, []byte(`"model":"sybil"`)) {
			w.WriteHeader(429)
			return
		}
		if !bytes.Contains(body, []byte(`"model":"nvidia"`)) || n > 4 {
			t.Error("unexpected route or replay")
			w.WriteHeader(500)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"private-response\"}}]}\n\n")
		if n == 4 {
			w.(http.Flusher).Flush()
			if reason == "canceled" {
				cancel()
			}
			<-r.Context().Done()
			return
		}
		io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer upstream.Close()
	t.Setenv("FS_MATRIX_LOCAL_TEST", "fixture-private")
	t.Setenv("FS_MATRIX_LOCAL_TEST_BASE_URL", upstream.URL+"/v1")
	lib, err := OpenConnections(filepath.Join(t.TempDir(), "matrix.db"))
	must(t, err)
	defer lib.Close()
	var plan []gateway.Connection
	for _, id := range []string{"sybil", "nvidia"} {
		c, err := lib.Change(t.Context(), "operator", id, id, gateway.Fields{
			Name: id, Model: id, Format: gateway.Chat, Enabled: true, BaseURL: upstream.URL + "/v1", KeyRef: "env:FS_MATRIX_LOCAL_TEST",
		}, false)
		must(t, err)
		plan = append(plan, c)
	}
	var outcomes []string
	relay, err := gateway.StartRoutes(ctx, plan, 5, func(o gateway.Observation) {
		outcomes = append(outcomes, o.Outcome)
		if err := lib.RecordInference(t.Context(), "opencode", o); err != nil {
			t.Error(err)
		}
	})
	must(t, err)
	for range 3 {
		req, err := http.NewRequestWithContext(t.Context(), "POST", relay.BaseURL+"/chat/completions", bytes.NewBufferString(`{"model":"sybil","stream":true}`))
		must(t, err)
		req.Header.Set("Authorization", "Bearer "+relay.Token)
		res, err := http.DefaultClient.Do(req)
		must(t, err)
		io.Copy(io.Discard, res.Body)
		res.Body.Close()
	}
	relay.Close()
	if !reflect.DeepEqual(outcomes, []string{"error", "success", "success", "unknown"}) || calls.Load() != 4 {
		t.Fatal(outcomes, calls.Load())
	}
	cfg := baseConfig(t)
	cfg.Modules.Library = lib
	tasks := demo.NewTasks()
	app, err := New(cfg, tasks, tasks)
	must(t, err)
	defer app.Close()
	rows := panel(t, app).get("/model-matrix", "ModelMatrix")["items"].([]any)
	if len(rows) != 2 || bytes.Contains(encode(rows), []byte("private")) || calls.Load() != 4 {
		t.Fatal("invalid or active matrix read")
	}
	for i, want := range []string{reason, "http_429"} {
		items := rows[i].(object)["inference"].([]any)
		if len(items) != 1 || items[0].(object)["reason"] != want {
			t.Fatal("missing or stale reason", items)
		}
	}
}
