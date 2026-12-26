package backend

import (
	"bytes"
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
		if len(item) != 4 || item["harness"] != "codex" || item["status"] != "error" || until.Sub(at) != 120*time.Second {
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
