package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"forge.local/backend"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
	"forge.local/taskpg/pgtest"
	"forge.local/worker"
	"forge.local/worker/config"
	"github.com/jackc/pgx/v5"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestSharedProfile(t *testing.T) {
	for _, driver := range []string{"sqlite", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			ctx := t.Context()
			dir := t.TempDir()
			yaml := filepath.Join(dir, "worker.yaml")
			t.Setenv("FS_PROJECTS_DIR", "")
			check(t, config.Init(yaml))
			raw, err := os.ReadFile(yaml)
			check(t, err)
			check(t, os.WriteFile(filepath.Join(dir, "fixture.yaml"), []byte("version: 1\ndurationMs: 200\n"), 0600))
			profile := strings.Replace(string(raw), "modules: []", "modules: [{id: demo, enabled: true, configFile: fixture.yaml}]", 1)
			var ports worker.Ports
			if driver == "postgres" {
				dsn := pgtest.Cluster(t)
				check(t, taskpg.Migrate(ctx, dsn))
				admin, err := pgx.Connect(ctx, dsn)
				check(t, err)
				_, err = admin.Exec(ctx, `
     CREATE ROLE editor LOGIN;
     CREATE ROLE runner LOGIN;
     GRANT USAGE ON SCHEMA forge_tasks TO editor,runner;
     GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),forge_tasks.write(text,text,text,jsonb) TO editor,runner;
     INSERT INTO forge_tasks.bindings VALUES ('editor','site',NULL),('runner','site','home');
    `)
				check(t, err)
				admin.Close(ctx)
				t.Setenv("FS_PANEL_DB", dsn+" user=editor")
				t.Setenv("FS_WORKER_DB", dsn+" user=runner")
				profile = strings.Replace(profile, "driver: sqlite\n  path: tasks.db", "driver: postgres\n  dsnRef: env:FS_WORKER_DB", 1)
			}
			check(t, os.WriteFile(yaml, []byte(profile), 0600))
			cfg, err := config.Load(yaml)
			check(t, err)
			if cfg.Tasks.Driver != driver {
				t.Fatal("wrong driver", cfg.Tasks.Driver)
			}
			check(t, os.MkdirAll(cfg.Worker.DataDir, 0700))
			server := httptest.NewUnstartedServer(nil)
			defer server.Close()
			o := settings{data: cfg.Worker.DataDir, addr: server.Listener.Addr().String(), grpc: "127.0.0.1:0", events: "127.0.0.1:0", driver: driver, local: true}
			panel, _, err := o.config()
			check(t, err)
			s, err := o.open(ctx)
			check(t, err)
			defer s.Close()
			_, err = s.RegisterProject(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "register"}, "site", dir)
			check(t, err)
			app, err := backend.New(panel, s, s)
			check(t, err)
			defer app.Close()
			server.Config.Handler = app.Panel()
			server.Start()
			post := func(path, key, body string, status int) string {
				t.Helper()
				req, err := http.NewRequestWithContext(ctx, "POST", server.URL+"/api/v1/projects/site/tasks"+path, strings.NewReader(body))
				check(t, err)
				req.Header.Set("Origin", server.URL)
				req.Header.Set("Idempotency-Key", key)
				req.Header.Set("Content-Type", "application/json")
				res, err := server.Client().Do(req)
				check(t, err)
				defer res.Body.Close()
				var v struct{ TaskID string }
				check(t, json.NewDecoder(res.Body).Decode(&v))
				if res.StatusCode != status || v.TaskID == "" {
					t.Fatal("task write", res.StatusCode, v)
				}
				return v.TaskID
			}
			id := post("", "new", `{"title":"integration","description":"","criteria":[],"dependsOn":[]}`, 201)
			for range 2 {
				post("/"+id+"/queue", "queue", `{"expectedRevision":"1"}`, 200)
			}
			w, err := worker.Open(ctx, cfg, ports)
			check(t, err)
			defer w.Close()
			_, _, source := w.Identity()
			expected, err := s.AuthorityID(ctx)
			check(t, err)
			if source != expected {
				t.Fatal("cross-dataset join")
			}
			run, cancel := context.WithTimeout(ctx, 10*time.Second)
			stopped := make(chan error, 1)
			go func() { stopped <- w.Run(run) }()
			defer func() { cancel(); check(t, <-stopped) }()
			for {
				task, err := s.Get(run, ts.Key{ProjectID: "site", TaskID: id})
				check(t, err)
				if task.Status == "done" {
					if task.Generation != 1 || task.Revision != 4 {
						t.Fatal("duplicate execution", task)
					}
					break
				}
				select {
				case <-run.Done():
					t.Fatal("did not finish", task.Status)
				case <-time.After(100 * time.Millisecond):
				}
			}
			snapshot, err := w.Snapshot(ctx)
			check(t, err)
			count := 0
			for _, frame := range snapshot {
				if frame.Type != "report.upsert" {
					continue
				}
				count++
				artifact := frame.Value.(worker.Object)["artifacts"].([]worker.Object)[0]
				meta, err := panel.Blobs.Stat(ctx, "site", artifact["artifactId"].(string))
				check(t, err)
				if meta.SHA256 != artifact["sha256"] {
					t.Fatal("mismatched blob")
				}
			}
			if count != 1 {
				t.Fatal("reports", count)
			}
		})
	}
}

func TestNoImplicitFallback(t *testing.T) {
	o := settings{driver: "postgres", data: t.TempDir()}
	t.Setenv("FS_PANEL_DB", "")
	if _, err := o.open(t.Context()); err == nil {
		t.Fatal("accepted missing PostgreSQL configuration")
	}
	if _, err := os.Stat(filepath.Join(o.data, "tasks.db")); !os.IsNotExist(err) {
		t.Fatal("opened SQLite fallback")
	}
	if _, _, err := o.config(); err == nil {
		t.Fatal("implicit local identity")
	}
	o.local = true
	o.addr = "0.0.0.0:8080"
	o.grpc = "127.0.0.1:8443"
	o.events = "127.0.0.1:8444"
	if _, _, err := o.config(); err == nil {
		t.Fatal("non-local listener")
	}
}
