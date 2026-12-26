package backend

import (
	"context"
	"forge.local/backend/demo"
	"os"
	"path/filepath"
	"testing"
)

func TestLibraryAPI(t *testing.T) {
	cfg := baseConfig(t)
	lib, e := OpenConnections(filepath.Join(t.TempDir(), "profiles.db"))
	must(t, e)
	defer lib.Close()
	cfg.Modules.Library = lib
	cfg.Modules.AnalyticsFile = filepath.Join(t.TempDir(), "summary.json")
	cfg.Allow = func(actor string, a Access) bool { return actor == "owner" }
	d := demo.NewTasks()
	app, e := New(cfg, d, d)
	must(t, e)
	defer app.Close()
	p := panel(t, app)
	path := "/connections/local"
	f := object{"revision": 0, "format": "openai-chat", "baseUrl": "https://example.invalid/v1", "keyRef": "env:FS_LOCAL", "model": "tiny", "enabled": false, "name": "local"}
	for range 2 {
		p.do("PUT", path, "create", `"0"`, f, 200, "Connection")
	}
	p.do("PUT", path, "stale", `"0"`, f, 412, "")
	f["apiKey"] = "raw"
	p.do("PUT", path, "secret", `"0"`, f, 400, "")
	p.get("/connections", "ConnectionPage")
	if p.post(path+"/test", "probe", object{"revision": 1}, 200, "ProbeResult")["ok"] != false {
		t.Fatal("unconfigured credentials")
	}
	if code, _, _ := p.call("observer", origin, "GET", "/connections", "", "", nil); code != 403 {
		t.Fatal(code)
	}
	if code, _, _ := p.call("owner", "https://other.invalid", "DELETE", path, "no", `"1"`, nil); code != 403 {
		t.Fatal(code)
	}
	p.do("DELETE", path, "del", `"1"`, nil, 204, "")
	p.do("GET", "/analytics", "", "", nil, 503, "")
	must(t, os.WriteFile(cfg.Modules.AnalyticsFile, []byte(`{"items":[],"secret":"no"}`), 0600))
	p.do("GET", "/analytics", "", "", nil, 503, "")
	must(t, os.WriteFile(cfg.Modules.AnalyticsFile, []byte(`{"items":[]}`), 0600))
	if _, ok := p.get("/analytics", "AnalyticsSummary")["incomplete"]; ok {
		t.Fatal("unexpected warning for a legacy file")
	}
	// The API flag is owned by the adapter. The file format stays strict.
	must(t, os.WriteFile(cfg.Modules.AnalyticsFile, []byte(`{"items":[],"incomplete":true}`), 0600))
	p.do("GET", "/analytics", "", "", nil, 503, "")
	must(t, os.WriteFile(cfg.Modules.AnalyticsFile, []byte(`{"items":[]}`), 0600))
	must(t, os.WriteFile(cfg.Modules.AnalyticsFile+".incomplete", []byte("private"), 0600))
	if code, _, _ := p.call("observer", origin, "GET", "/analytics", "", "", nil); code != 403 {
		t.Fatal(code)
	}
	if out := p.get("/analytics", "AnalyticsSummary"); out["incomplete"] != true || len(out) != 2 || len(out["items"].([]any)) != 0 {
		t.Fatal("lost gap or exposed marker content", out)
	}
	must(t, os.Remove(cfg.Modules.AnalyticsFile))
	if out := p.get("/analytics", "AnalyticsSummary"); out["incomplete"] != true || len(out["items"].([]any)) != 0 {
		t.Fatal("no snapshot after a failed first export", out)
	}
	must(t, os.WriteFile(cfg.Modules.AnalyticsFile, []byte(`{"items":[],"secret":"no"}`), 0600))
	p.do("GET", "/analytics", "", "", nil, 503, "")
}

func TestOperationsBoundary(t *testing.T) {
	cfg := baseConfig(t)
	cfg.Allow = func(actor string, a Access) bool { return actor == "owner" && (a.Project == "" || a.Project == "site") }
	summary := object{"generatedAt": "2026-12-26T01:00:00Z", "projectId": "site", "orders": []object{}, "modules": []object{}, "routes": []object{}, "policies": []object{}}
	cfg.Modules.Operations = func(ctx context.Context) (any, error) { return summary, nil }
	d := demo.NewTasks()
	app, e := New(cfg, d, d)
	must(t, e)
	defer app.Close()
	p := panel(t, app)
	p.get("/operations", "OperationsSummary")
	p.get("/operations?projectId=site", "OperationsSummary")
	p.do("GET", "/operations?projectId=other", "", "", nil, 403, "")
	p.do("GET", "/operations?projectId=site&projectId=other", "", "", nil, 400, "")
	app.cfg.Modules.ProjectOperations = func(ctx context.Context, id string) (any, error) {
		return object{"projectId": "another", "generatedAt": "2026-12-26T01:00:00Z", "orders": []object{}, "modules": []object{}, "routes": []object{}, "policies": []object{}}, nil
	}
	p.do("GET", "/operations?projectId=site", "", "", nil, 503, "")
	if code, _, _ := p.call("observer", origin, "GET", "/operations", "", "", nil); code != 403 {
		t.Fatal(code)
	}
	summary["projectId"] = "other"
	p.do("GET", "/operations", "", "", nil, 403, "")
	summary["projectId"] = "site"
	summary["orders"] = []object{{"id": "job", "state": "unknown", "target": "a", "kind": "cleanup", "deadline": "2026-12-26T01:00:00Z", "text": "private"}}
	p.do("GET", "/operations", "", "", nil, 503, "")
}
