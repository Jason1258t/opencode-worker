package backend

import (
	"context"
	"errors"
	"maps"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"forge.local/backend/demo"
	ts "forge.local/contracts/taskservice/v1"
)

const repositoryPath = "/repository-profiles"

type repositoryStub struct {
	list    func() (any, error)
	connect func(actor, key string, input object) (any, error)
}

func (s repositoryStub) List(context.Context) (any, error) {
	return s.list()
}
func (s repositoryStub) Connect(_ context.Context, actor, key string, input object) (any, error) {
	return s.connect(actor, key, input)
}

func repositoryPanel(t *testing.T, cfg Config) (panelClient, func()) {
	t.Helper()
	d := demo.NewTasks()
	app, err := New(cfg, d, d)
	must(t, err)
	srv := httptest.NewServer(app.Panel())
	stop := sync.OnceFunc(func() {
		srv.Close()
		must(t, app.Close())
	})
	t.Cleanup(stop)
	return panelClient{t, srv.URL + "/api/v1"}, stop
}

func repositoryFixture(t *testing.T) (object, object, object) {
	var example object
	fixture(t, "panel", &example)
	return example["RepositoryInput"].(object), example["RepositoryProfile"].(object), example["RepositoryProfilePage"].(object)
}

func TestRepositoryLostResponse(t *testing.T) {
	input, profile, page := repositoryFixture(t)
	cfg := baseConfig(t)
	// The receipt belongs to the module and survives a Backend restart.
	var mu sync.Mutex
	var applied bool
	var writes int
	cfg.Modules.RepositoryProfiles = repositoryStub{
		list: func() (any, error) {
			mu.Lock()
			defer mu.Unlock()
			if !applied {
				return object{"items": []any{}, "environments": page["environments"]}, nil
			}
			return page, nil
		},
		connect: func(actor, key string, body object) (any, error) {
			mu.Lock()
			defer mu.Unlock()
			if actor != "owner" || key != "intent-1" {
				t.Errorf("unexpected principal or intent")
				return nil, ts.ErrInvalidRequest
			}
			if !reflect.DeepEqual(body, input) {
				return nil, ts.ErrKeyReuse
			}
			if !applied {
				applied = true
				writes++
				return nil, ts.ErrUnknown
			}
			return profile, nil
		},
	}
	p, stop := repositoryPanel(t, cfg)
	if got := p.post(repositoryPath, "intent-1", input, 503, ""); got["code"] != "outcome_unknown" || got["retryable"] != false {
		t.Fatal(got)
	}
	stop()
	p, stop = repositoryPanel(t, cfg)
	if got := p.get(repositoryPath, "RepositoryProfilePage"); !reflect.DeepEqual(got, page) {
		t.Fatal(got)
	}
	if got := p.post(repositoryPath, "intent-1", input, 200, "RepositoryProfile"); !reflect.DeepEqual(got, profile) {
		t.Fatal(got)
	}
	changed := maps.Clone(input)
	changed["projectId"] = "another"
	if got := p.post(repositoryPath, "intent-1", changed, 409, ""); got["code"] != "idempotency_conflict" {
		t.Fatal(got)
	}
	changed["projectId"], changed["branch"] = "site", "main"
	if got := p.post(repositoryPath, "intent-2", changed, 409, ""); got["code"] != "state_conflict" {
		t.Fatal(got)
	}
	stop()
	if writes != 1 {
		t.Fatalf("got %d writes", writes)
	}
}

func TestRepositoryPermissions(t *testing.T) {
	input, profile, page := repositoryFixture(t)
	hidden := maps.Clone(profile)
	hidden["projectId"] = "private"
	other := maps.Clone(profile)
	other["projectId"], other["route"] = "second", "private"
	page["items"] = []any{hidden, profile, other}
	page["environments"].([]any)[0].(object)["routes"] = []string{"private", "writer"}
	cfg := baseConfig(t)
	cfg.Allow = func(actor string, a Access) bool {
		switch a.Operation {
		case "listRoutes":
			return actor != "restricted" && (a.Route == "" || a.Route == "writer")
		case "listRepositoryProfiles":
			return actor == "owner" && a.Project != "private"
		case "connectRepository":
			return actor != "reader" && a.Project == "site" && a.Route == "writer"
		}
		return false
	}
	cfg.Modules.RepositoryProfiles = repositoryStub{
		list: func() (any, error) { return page, nil },
		connect: func(string, string, object) (any, error) {
			t.Error("unauthorized write")
			return nil, nil
		},
	}
	p, _ := repositoryPanel(t, cfg)
	got := p.get(repositoryPath, "RepositoryProfilePage")
	if !reflect.DeepEqual(got["items"], []any{profile}) ||
		!reflect.DeepEqual(got["environments"].([]any)[0].(object)["routes"], []any{"writer"}) {
		t.Fatal(got)
	}
	for _, req := range []struct{ actor, method, site string }{
		{"reader", "GET", origin}, {"reader", "POST", origin},
		{"restricted", "POST", origin}, {"owner", "POST", "https://other.invalid"},
	} {
		status, _, err := p.call(req.actor, req.site, req.method, repositoryPath, "intent", "", input)
		must(t, err)
		if status != 403 {
			t.Fatal(req, status)
		}
	}
	changed := maps.Clone(input)
	changed["projectId"] = "private"
	p.post(repositoryPath, "intent", changed, 403, "")
}

func TestRepositoryValidation(t *testing.T) {
	input, profile, page := repositoryFixture(t)
	cfg := baseConfig(t)
	p, _ := repositoryPanel(t, cfg)
	p.do("GET", repositoryPath, "", "", nil, 503, "")
	p.post(repositoryPath, "intent", input, 503, "")

	page["items"] = []any{}
	cfg.Modules.RepositoryProfiles = repositoryStub{
		list: func() (any, error) { return page, nil },
		connect: func(_ string, key string, body object) (any, error) {
			result := maps.Clone(profile)
			switch key {
			case "local", "nested":
				result["repository"], result["branch"] = body["repository"], body["branch"]
			case "wrong":
				result["projectId"] = "another"
			case "unsafe":
				result["repository"] = "https://secret@github.com/org/repo"
			case "extra":
				result["diagnostic"] = "secret"
			case "timeout":
				return nil, context.DeadlineExceeded
			case "conflict":
				return nil, ts.ErrConflict
			case "failure":
				return nil, errors.New("secret")
			case "malformed":
				return make(chan int), nil
			default:
				t.Error("invalid input reached Connect")
			}
			return result, nil
		},
	}
	p, _ = repositoryPanel(t, cfg)
	p.post(repositoryPath, "", input, 400, "")
	for k, v := range (object{
		"environment": "unlisted", "check": "unknown", "route": "elsewhere", "command": "sh",
		"paths": []string{"src/../file"}, "branch": "--option", "timeoutSeconds": 901,
		"projectId": "Invalid", "repository": "https://secret@github.com/org/repo",
	}) {
		bad := maps.Clone(input)
		bad[k] = v
		p.post(repositoryPath, "bad", bad, 400, "")
	}
	for _, source := range []string{"https://github.com:443/o/r", "https://git.invalid/o/r%2Fx", "https://github.com/o/r?q=secret",
		"https://github.com/o/ghp_example", "local:/tmp/repo", "file:///tmp/repo"} {
		bad := maps.Clone(input)
		bad["repository"] = source
		p.post(repositoryPath, "bad", bad, 400, "")
	}
	bad := maps.Clone(input)
	bad["paths"] = []string{"src/.env.local"}
	p.post(repositoryPath, "bad", bad, 400, "")
	for _, key := range []string{"wrong", "unsafe", "extra", "malformed", "timeout", "failure"} {
		got := p.post(repositoryPath, key, input, 503, "")
		if strings.Contains(string(encode(got)), "secret") || key != "failure" && got["code"] != "outcome_unknown" {
			t.Fatal(got)
		}
	}
	p.post(repositoryPath, "conflict", input, 409, "")
	input["repository"], input["branch"] = "https://git.example.org/team/sub-group/task-management-toolkit.git", "work"
	p.post(repositoryPath, "nested", input, 200, "RepositoryProfile")
	input["repository"] = "local:demo"
	p.post(repositoryPath, "local", input, 200, "RepositoryProfile")
}

func TestRepositoryInvalidList(t *testing.T) {
	_, profile, page := repositoryFixture(t)
	unsafe := maps.Clone(profile)
	unsafe["repository"] = "https://secret@github.com/org/repo"
	for _, items := range []any{nil, []object{unsafe}, []object{profile, profile}} {
		cfg := baseConfig(t)
		cfg.Modules.RepositoryProfiles = repositoryStub{list: func() (any, error) {
			return object{"environments": page["environments"], "items": items}, nil
		}}
		p, _ := repositoryPanel(t, cfg)
		p.do("GET", repositoryPath, "", "", nil, 503, "")
	}
}

func TestRepositoryPrivateEditRecovery(t *testing.T) {
	input, profile, page := repositoryFixture(t)
	input["accessId"], input["remoteBranch"] = "work", "forge/one"
	profile["accessId"], profile["remoteBranch"] = input["accessId"], input["remoteBranch"]
	page["accesses"] = []object{{"id": "work", "repository": input["repository"], "canPublish": true}}
	page["items"] = []object{profile}
	input["timeoutSeconds"], input["revision"] = float64(300), float64(1)
	cfg := baseConfig(t)
	var mu sync.Mutex
	writes := 0
	cfg.Modules.RepositoryProfiles = repositoryStub{
		list: func() (any, error) {
			mu.Lock()
			defer mu.Unlock()
			return page, nil
		},
		connect: func(actor, key string, body object) (any, error) {
			mu.Lock()
			defer mu.Unlock()
			if key != "edit" || actor != "owner" || !reflect.DeepEqual(body, input) {
				t.Error("unexpected write", key)
				return nil, ts.ErrState
			}
			if profile["revision"] == nil {
				profile["revision"], profile["timeoutSeconds"] = float64(2), body["timeoutSeconds"]
				writes++
				return nil, ts.ErrUnknown
			}
			return profile, nil
		},
	}
	p, stop := repositoryPanel(t, cfg)
	// The pre-revision profile can be edited with expected revision 1.
	for field, value := range (object{"revision": float64(2), "branch": "main", "remoteBranch": "forge/two", "projectId": "another"}) {
		bad := maps.Clone(input)
		bad[field] = value
		p.post(repositoryPath, "bad", bad, 409, "")
	}
	bad := maps.Clone(input)
	delete(bad, "revision")
	p.post(repositoryPath, "missing-revision", bad, 409, "")
	bad["revision"], bad["check"] = 1, "unlisted"
	p.post(repositoryPath, "bad-check", bad, 400, "")
	if result := p.post(repositoryPath, "edit", input, 503, ""); result["code"] != "outcome_unknown" {
		t.Fatal(result)
	}
	stop()
	// The old environment is no longer available but an exact replay is safe.
	page["environments"] = []any{}
	p, stop = repositoryPanel(t, cfg)
	if listed := p.get(repositoryPath, "RepositoryProfilePage"); !reflect.DeepEqual(listed["items"], []any{profile}) {
		t.Fatal(listed)
	}
	if got := p.post(repositoryPath, "edit", input, 200, "RepositoryProfile"); !reflect.DeepEqual(got, profile) {
		t.Fatal(got)
	}
	stale := maps.Clone(input)
	stale["timeoutSeconds"] = 200
	p.post(repositoryPath, "stale", stale, 409, "")
	stop()
	if writes != 1 {
		t.Fatalf("got %d writes", writes)
	}
}

func TestRepositoryAccessPolicy(t *testing.T) {
	input, profile, page := repositoryFixture(t)
	private := object{"id": "work", "repository": input["repository"], "canPublish": true}
	hidden := object{"id": "hidden", "repository": "https://github.com/acme/hidden.git", "canPublish": true}
	readOnly := object{"id": "read", "repository": input["repository"], "canPublish": false}
	page["accesses"] = []object{private, hidden, readOnly}
	profile["projectId"], profile["accessId"], profile["repository"] = "hidden-project", "hidden", hidden["repository"]
	orphan := maps.Clone(profile)
	orphan["projectId"], orphan["accessId"] = "orphan", "revoked"
	moved := maps.Clone(profile)
	moved["projectId"], moved["accessId"] = "moved", "read"
	page["items"] = []object{profile, orphan, moved}
	cfg := baseConfig(t)
	cfg.Allow = func(actor string, a Access) bool {
		switch a.Operation {
		case "listRepositoryAccess":
			return a.RepositoryAccess != "hidden"
		case "publishRepository":
			return actor == "owner" && (a.RepositoryAccess == "work" || a.RepositoryAccess == "read") && a.Project == "site" && a.RemoteBranch == "forge/test" && a.Route == "writer"
		default:
			return true
		}
	}
	cfg.Modules.RepositoryProfiles = repositoryStub{
		list: func() (any, error) { return page, nil },
		connect: func(actor, key string, body object) (any, error) {
			if key != "ok" {
				t.Error("unexpected write", key)
			}
			out := maps.Clone(body)
			out["revision"], out["commit"], out["deliveryBranch"], out["state"] = 1, profile["commit"], "work", "ready"
			return out, nil
		},
	}
	p, _ := repositoryPanel(t, cfg)
	got := p.get(repositoryPath, "RepositoryProfilePage")
	if !reflect.DeepEqual(got["accesses"], []any{private, readOnly}) || len(got["items"].([]any)) != 0 {
		t.Fatal(got)
	}
	for _, alias := range []string{"unknown", "hidden"} {
		input["accessId"] = alias
		p.post(repositoryPath, "forbidden", input, 403, "")
	}
	input["accessId"] = "read"
	p.post(repositoryPath, "ok", input, 200, "RepositoryProfile")
	input["remoteBranch"] = "forge/test"
	p.post(repositoryPath, "no-publish", input, 403, "")
	input["accessId"] = "work"
	status, _, err := p.call("reader", origin, "POST", repositoryPath, "denied", "", input)
	must(t, err)
	if status != 403 {
		t.Fatal(status)
	}
	misbound := maps.Clone(input)
	misbound["repository"] = "https://github.com/acme/other.git"
	p.post(repositoryPath, "wrong-source", misbound, 403, "")
	p.post(repositoryPath, "ok", input, 200, "RepositoryProfile")
	for k, v := range (object{"branch": "forge/test", "repository": "local:demo", "accessId": "ghp_example", "remoteBranch": "release", "revision": 0}) {
		bad := maps.Clone(input)
		bad[k] = v
		p.post(repositoryPath, "invalid", bad, 400, "")
	}
	delete(input, "accessId")
	p.post(repositoryPath, "no-access", input, 400, "")
}

func TestRepositoryRejectChangedResult(t *testing.T) {
	input, profile, page := repositoryFixture(t)
	input["revision"] = 1
	input["timeoutSeconds"] = 240
	cfg := baseConfig(t)
	cfg.Modules.RepositoryProfiles = repositoryStub{
		list: func() (any, error) { return page, nil },
		connect: func(_ string, key string, body object) (any, error) {
			out := maps.Clone(profile)
			out["timeoutSeconds"], out["revision"] = body["timeoutSeconds"], 2
			switch key {
			case "commit":
				out["commit"] = strings.Repeat("a", 40)
			case "revision":
				out["revision"] = 3
			case "access":
				out["accessId"] = "private"
			case "paths":
				body["paths"].([]any)[0] = "another"
				out["paths"] = body["paths"]
			}
			return out, nil
		},
	}
	p, _ := repositoryPanel(t, cfg)
	for _, key := range []string{"commit", "revision", "access", "paths"} {
		if result := p.post(repositoryPath, key, input, 503, ""); result["code"] != "outcome_unknown" {
			t.Fatal(result)
		}
	}
}

func TestRepositoryInvalidAccessList(t *testing.T) {
	valid := object{"id": "work", "repository": "https://github.com/acme/demo.git", "canPublish": true}
	for _, entries := range [][]object{{valid, valid},
		{{"id": "work", "repository": "https://github.com/acme/ghp_example.git", "canPublish": false}},
		{{"id": "github_pat_example", "repository": "https://github.com/acme/demo.git", "canPublish": false}},
		{{"id": "work", "repository": "https://github.com/acme/demo.git", "canPublish": false, "token": "secret"}},
	} {
		_, _, page := repositoryFixture(t)
		page["accesses"] = entries
		cfg := baseConfig(t)
		cfg.Modules.RepositoryProfiles = repositoryStub{list: func() (any, error) { return page, nil }}
		p, stop := repositoryPanel(t, cfg)
		p.do("GET", repositoryPath, "", "", nil, 503, "")
		stop()
	}
}
