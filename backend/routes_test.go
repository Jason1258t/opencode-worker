package backend

import (
	"context"
	"errors"
	"maps"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"forge.local/backend/demo"
	"forge.local/gateway"
)

func routePanel(t *testing.T, cfg Config, db string) (panelClient, *gateway.Library, func()) {
	t.Helper()
	lib, err := OpenConnections(db)
	must(t, err)
	cfg.Modules.Library = lib
	cfg.Allow = func(actor string, a Access) bool {
		switch actor {
		case "editor":
			return a.Operation == "listConnections" || a.Operation == "saveConnection" || a.Operation == "deleteConnection"
		case "reader":
			return a.Operation == "listRoutes" && (a.Route == "" || a.Route == "writer")
		case "owner":
			return a.Operation == "listRoutes" || (a.Operation == "saveRoute" || a.Operation == "deleteRoute") && a.Route != ""
		}
		return false
	}
	d := demo.NewTasks()
	app, err := New(cfg, d, d)
	must(t, err)
	srv := httptest.NewServer(app.Panel())
	stop := sync.OnceFunc(func() {
		srv.Close()
		must(t, app.Close())
		must(t, lib.Close())
	})
	t.Cleanup(stop)
	return panelClient{t, srv.URL + "/api/v1"}, lib, stop
}

func TestRouteAPI(t *testing.T) {
	cfg := baseConfig(t)
	db := filepath.Join(t.TempDir(), "library.db")
	p, _, stop := routePanel(t, cfg, db)
	const path = "/routes/writer"
	var example object
	fixture(t, "panel", &example)
	fields := example["RouteFields"].(object)
	connection := object{"revision": 0, "format": "openai-chat", "baseUrl": "https://example.invalid/v1", "keyRef": "env:FS_ROUTE_FIXTURE", "model": "tiny", "enabled": false, "name": "local"}
	saveConnection := func(id, key, tag string) {
		t.Helper()
		code, b, err := p.call("editor", origin, "PUT", "/connections/"+id, key, tag, connection)
		must(t, err)
		if code != 200 {
			t.Fatalf("connection %s: %d %s", id, code, b)
		}
	}
	saveConnection("primary", "first", `"0"`)
	saveConnection("backup", "second", `"0"`)
	if len(p.get("/routes", "RoutePage")["items"].([]any)) != 0 {
		t.Fatal("expected an empty route library")
	}
	p.do("PUT", path, "", `"0"`, fields, 400, "")
	p.do("PUT", path, "no-rev", "", fields, 400, "")
	p.do("PUT", path, "too-large", `"9007199254740992"`, fields, 400, "")
	invalidFields := object{
		"id": "other", "revision": 0, "keyRef": "env:TEST", "apiKey": "raw",
		"harness": "codex", "connections": []string{"primary"},
	}
	for k, v := range invalidFields {
		bad := maps.Clone(fields)
		bad[k] = v
		p.do("PUT", path, "bad-"+k, `"0"`, bad, 400, "")
	}
	missing := maps.Clone(fields)
	missing["connections"] = []string{"primary", "unknown"}
	p.do("PUT", path, "missing", `"0"`, missing, 404, "")
	want := maps.Clone(fields)
	want["id"], want["revision"] = "writer", float64(1)
	saved := p.do("PUT", path, "create", `"0"`, fields, 200, "Route")
	if !reflect.DeepEqual(saved, want) {
		t.Fatalf("unexpected route response %v", saved)
	}

	// Retry as if the response was lost, after restarting with the same files.
	stop()
	p, lib, _ := routePanel(t, cfg, db)
	if got := p.do("PUT", path, "create", `"0"`, fields, 200, "Route"); !reflect.DeepEqual(got, saved) {
		t.Fatal(got)
	}
	p.do("PUT", path, "stale", `"0"`, fields, 412, "")
	update := maps.Clone(fields)
	update["connections"] = []any{"backup", "primary"}
	p.do("PUT", path, "create", `"0"`, update, 409, "")
	current := p.do("PUT", path, "reorder", `"1"`, update, 200, "Route")
	if current["revision"] != float64(2) || !reflect.DeepEqual(current["connections"], update["connections"]) {
		t.Fatal(current)
	}
	if got := p.do("PUT", path, "create", `"0"`, fields, 200, "Route"); !reflect.DeepEqual(got, saved) {
		t.Fatal("lost original receipt", got)
	}
	if items := p.get("/routes", "RoutePage")["items"]; !reflect.DeepEqual(items, []any{current}) {
		t.Fatal("retry changed current route", items)
	}

	// Updating a connection cannot implicitly reapprove the route's target.
	connection["model"], connection["revision"] = "changed", 1
	saveConnection("primary", "edit", `"1"`)
	if _, _, err := lib.ResolveRoute(t.Context(), "writer"); !errors.Is(err, gateway.ErrChanged) {
		t.Fatalf("route target not pinned: %v", err)
	}
	p.do("PUT", "/routes/hidden", "hidden", `"0"`, fields, 200, "Route")
	code, b, err := p.call("reader", origin, "GET", "/routes", "", "", nil)
	must(t, err)
	page, err := decode(b, "RoutePage")
	must(t, err)
	if code != 200 || !reflect.DeepEqual(page["items"], []any{current}) {
		t.Fatal("unexpected reader view", code, page)
	}
	for _, tc := range []struct{ actor, site string }{
		{"editor", origin}, {"reader", origin}, {"owner", "https://other.invalid"},
	} {
		for _, req := range []struct {
			method, path, key, tag string
			body                   object
		}{
			{"GET", "/routes", "", "", nil},
			{"PUT", path, "reorder", `"1"`, update},
			{"DELETE", path, "remove", `"2"`, nil},
		} {
			if tc.actor == "reader" && req.method == "GET" {
				continue
			}
			code, _, err := p.call(tc.actor, tc.site, req.method, req.path, req.key, req.tag, req.body)
			must(t, err)
			if code != 403 {
				t.Fatalf("%s %s %s: got %d", tc.actor, tc.site, req.method, code)
			}
		}
	}
	p.do("DELETE", path, "stale-delete", `"1"`, nil, 412, "")
	for range 2 {
		p.do("DELETE", path, "remove", `"2"`, nil, 204, "")
	}
	p.do("DELETE", path, "gone", `"2"`, nil, 404, "")
	items, err := lib.Routes(t.Context())
	must(t, err)
	if len(items) != 1 || items[0].ID != "hidden" {
		t.Fatal("unexpected persisted routes", items)
	}
}

func TestRoutesDisabled(t *testing.T) {
	p := standalone(t)
	p.do("GET", "/routes", "", "", nil, 503, "")
	p.do("DELETE", "/routes/writer", "remove", `"1"`, nil, 503, "")
}

func TestRouteSummaryAccess(t *testing.T) {
	cfg := baseConfig(t)
	cfg.Allow = func(actor string, a Access) bool {
		return a.Operation == "operationsSummary" ||
			actor == "reader" && a.Operation == "listRoutes" && (a.Route == "" || a.Route == "writer")
	}
	cfg.Modules.Operations = func(context.Context) (any, error) {
		return object{
			"generatedAt": "2026-12-26T01:00:00Z", "projectId": "site",
			"orders": []object{}, "modules": []object{}, "policies": []object{},
			"routes": []object{
				{"id": "writer", "harness": "opencode", "connections": []string{"primary"}, "fallbackOnLimit": false},
				{"id": "hidden", "harness": "opencode", "connections": []string{"private"}, "fallbackOnLimit": false},
			},
		}, nil
	}
	d := demo.NewTasks()
	app, err := New(cfg, d, d)
	must(t, err)
	defer app.Close()
	p := panel(t, app)
	for actor, want := range map[string]int{"dashboard": 0, "reader": 1} {
		code, b, err := p.call(actor, origin, "GET", "/operations", "", "", nil)
		must(t, err)
		summary, err := decode(b, "OperationsSummary")
		must(t, err)
		routes := summary["routes"].([]any)
		if code != 200 || len(routes) != want || want == 1 && routes[0].(object)["id"] != "writer" {
			t.Fatal(actor, code, routes)
		}
	}
}
