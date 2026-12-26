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
