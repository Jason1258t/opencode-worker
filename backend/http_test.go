package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/backend/demo"
	"github.com/coder/websocket"
)

const origin = "https://panel.test"
const tasks = "/projects/site/tasks"
const workerURL = "/workers/w1"

type panelClient struct {
	t   *testing.T
	url string
}

func baseConfig(t *testing.T) Config {
	return Config{Database: filepath.Join(t.TempDir(), "state.db"), Origin: origin,
		Authenticate: func(r *http.Request) string { return r.Header.Get("X-Test-Actor") },
		Allow: func(actor string, a Access) bool {
			return actor == "owner" || actor == "observer" && a.Session == "" && a.Operation != "getSession" && a.Operation != "downloadArtifact"
		}}
}
func panel(t *testing.T, s *Server) panelClient {
	var handlers sync.WaitGroup
	h := s.Panel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlers.Add(1)
		defer handlers.Done()
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(func() {
		// subscribe registers client cleanup last. Closing a client does not
		// join its handler, and httptest stops tracking hijacked WebSockets.
		// Stop new requests first, then drain any remaining cursor writes.
		srv.Close()
		handlers.Wait()
	})
	return panelClient{t, srv.URL + "/api/v1"}
}
func standalone(t *testing.T) panelClient {
	tasks := demo.NewTasks()
	s, err := New(baseConfig(t), tasks, tasks)
	must(t, err)
	t.Cleanup(func() {
		must(t, s.Close())
		if n := s.db.Stats().OpenConnections; n != 0 {
			t.Errorf("%d SQLite connections still open after panel shutdown", n)
		}
	})
	return panel(t, s)
}
func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func fixture(t *testing.T, name string, v any) {
	t.Helper()
	b, err := os.ReadFile("../contracts/fixtures/" + name + ".json")
	must(t, err)
	must(t, json.Unmarshal(b, v))
}
func (p panelClient) call(actor, site, method, path, key, tag string, body object) (int, []byte, error) {
	var payload []byte
	if body != nil {
		payload = encode(body)
	}
	req, err := http.NewRequest(method, p.url+path, bytes.NewReader(payload))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("X-Test-Actor", actor)
	req.Header.Set("Origin", site)
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	if tag != "" {
		req.Header.Set("If-Match", tag)
	}
	resp, err := (&http.Client{Timeout: 4 * time.Second}).Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 && resp.Header.Get("Content-Type") != "application/problem+json" {
		return 0, nil, fmt.Errorf("non-problem response %s", b)
	}
	return resp.StatusCode, b, err
}
func (p panelClient) do(method, path, key, tag string, body object, status int, name string) object {
	p.t.Helper()
	code, b, err := p.call("owner", origin, method, path, key, tag, body)
	must(p.t, err)
	if code != status {
		p.t.Fatalf("%s %s got %d want %d %s", method, path, code, status, b)
	}
	if code == 204 {
		if len(b) != 0 {
			p.t.Fatal("unexpected body")
		}
		return nil
	}
	if code >= 400 {
		name = "Problem"
	}
	v, err := decode(b, name)
	if err != nil {
		p.t.Fatalf("%s invalid %s: %s", path, name, b)
	}
	return v
}
func (p panelClient) get(path, model string) object {
	p.t.Helper()
	return p.do("GET", path, "", "", nil, 200, model)
}
func (p panelClient) post(path, key string, b object, status int, model string) object {
	p.t.Helper()
	return p.do("POST", path, key, "", b, status, model)
}
func fields(title string, deps ...string) object {
	return object{"title": title, "description": "", "criteria": []string{"check"}, "dependsOn": append([]string{}, deps...)}
}
func (p panelClient) create(key string, deps ...string) string {
	p.t.Helper()
	return field(p.post(tasks, key, fields(key, deps...), 201, "Task"), "taskId")
}

func (p panelClient) subscribe(actor string, scope object, after string) *websocket.Conn {
	p.t.Helper()
	ctx, cancel := context.WithTimeout(p.t.Context(), 4*time.Second)
	defer cancel()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(p.url, "http")+"/events", &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {origin}, "X-Test-Actor": {actor}}})
	must(p.t, err)
	p.t.Cleanup(func() { c.CloseNow() })
	must(p.t, sendJSON(ctx, c, object{"type": "subscribe", "scope": scope, "after": after}))
	return c
}
func readFrame(t *testing.T, c *websocket.Conn, model, typ string) object {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	_, b, err := c.Read(ctx)
	must(t, err)
	v, err := decode(b, model)
	must(t, err)
	if v["type"] != typ {
		t.Fatalf("expected %s got %s", typ, b)
	}
	return v
}

func TestTasksNoWorkers(t *testing.T) {
	p := standalone(t)
	if len(p.get("/workers", "WorkerPage")["items"].([]any)) != 0 {
		t.Fatal("unexpected workers")
	}
	if !bytes.Contains(encode(p.get("/projects", "ProjectPage")), []byte("site")) {
		t.Fatal("missing project")
	}
	empty := p.get(tasks, "TaskPage")
	a := p.create("A")
	if a != p.create("A") {
		t.Fatal("duplicate create")
	}
	if p.post(tasks, "A", fields("another"), 409, "")["code"] != "idempotency_conflict" {
		t.Fatal("reuse")
	}
	b := p.create("B", a)
	p.post(tasks, "bad", fields("bad", "absent"), 422, "")
	p.post(tasks, "blank", fields("  "), 400, "")
	path := tasks + "/" + a
	p.do("PUT", path, "cycle", `"1"`, fields("a", b), 422, "")
	p.do("PUT", path, "self", `"1"`, fields("a", a), 422, "")
	p.do("DELETE", path, "used", `"1"`, nil, 422, "")
	p.do("PUT", path, "bad", "1", fields("bad"), 400, "")
	p.do("PUT", path, "", "", fields("bad"), 400, "")
	p.do("GET", tasks+"?limit=101", "", "", nil, 400, "")
	p.do("GET", tasks+"?cursor=fake", "", "", nil, 410, "")
	page := p.get(tasks+"?limit=1", "TaskPage")
	third := p.create("C")
	next := p.get(tasks+"?cursor="+field(page, "nextCursor"), "TaskPage")
	if page["cursor"] != next["cursor"] || next["nextCursor"] != nil || bytes.Contains(encode(next), []byte(third)) {
		t.Fatal("unstable page")
	}
	scope := object{"projectId": "site"}
	c := p.subscribe("owner", scope, field(empty, "cursor"))
	readFrame(t, c, "server", "ready")
	change := readFrame(t, c, "server", "task.changed")
	if change["taskId"] != a {
		t.Fatal(change)
	}
	c.CloseNow()
	c = p.subscribe("owner", scope, field(change, "cursor"))
	readFrame(t, c, "server", "ready")
	if readFrame(t, c, "server", "task.changed")["taskId"] != b {
		t.Fatal("wrong replay")
	}
	readFrame(t, p.subscribe("observer", scope, field(change, "cursor")), "server", "reset")
	var successes, conflicts atomic.Int32
	done := make(chan bool, 2)
	for i := range 2 {
		go func() {
			key := fmt.Sprint(i)
			code, data, err := p.call("owner", origin, "PUT", path, key, `"1"`, fields(key))
			if err == nil && code == 200 {
				successes.Add(1)
			}
			if code == 412 && bytes.Contains(data, []byte("revision_conflict")) {
				conflicts.Add(1)
			}
			done <- true
		}()
	}
	<-done
	<-done
	if successes.Load() != 1 || conflicts.Load() != 1 {
		t.Fatal("lost CAS")
	}
	if p.get(path, "Task")["revision"] != "2" {
		t.Fatal("incorrect revision")
	}
	enqueue := object{"expectedRevision": "2"}
	for range 2 {
		item := p.post(path+"/queue", "queue", enqueue, 200, "Task")
		if item["generation"] != float64(1) || item["revision"] != "3" || item["status"] != "queued" {
			t.Fatal(item)
		}
	}
	p.post(path+"/queue", "queue", object{"expectedRevision": "3"}, 409, "")
	if p.post(tasks+"/"+b+"/queue", "blocked", object{"expectedRevision": "1"}, 200, "Task")["status"] != "blocked" {
		t.Fatal("dependency ignored")
	}
	if len(p.get(path+"/attempts", "AttemptPage")["items"].([]any)) != 0 {
		t.Fatal("unexpected attempt")
	}
	for range 2 {
		p.do("DELETE", tasks+"/"+third, "del", `"1"`, nil, 204, "")
	}
	p.do("GET", tasks+"/"+third, "", "", nil, 404, "")
}
func TestBoundary(t *testing.T) {
	p := standalone(t)
	for _, tc := range []struct {
		actor, site string
		code        int
	}{{"", origin, 401}, {"owner", "https://wrong.test", 403}, {"owner", "", 403}, {"stranger", origin, 403}} {
		code, _, err := p.call(tc.actor, tc.site, "POST", tasks, "a", "", fields("a"))
		must(t, err)
		if code != tc.code {
			t.Fatal(code)
		}
	}
	b := fields("x")
	b["status"] = "done"
	p.post(tasks, "x", b, 400, "")
	_, res, err := websocket.Dial(t.Context(), "ws"+strings.TrimPrefix(p.url, "http")+"/events", &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"https://wrong.test"}, "X-Test-Actor": {"owner"}}})
	if err == nil || res == nil || res.StatusCode != 403 {
		t.Fatal("origin accepted")
	}
}

func TestRevokeStream(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	var revoked atomic.Bool
	cfg.Allow = func(_ string, _ Access) bool { return !revoked.Load() }
	m := demo.NewTasks()
	s, err := New(cfg, m, m)
	must(t, err)
	defer s.Close()
	p := panel(t, s)
	c := p.subscribe("owner", object{"projectId": "site"}, field(p.get(tasks, "TaskPage"), "cursor"))
	readFrame(t, c, "server", "ready")
	revoked.Store(true)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if _, _, err := c.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatal(err)
	}
}
