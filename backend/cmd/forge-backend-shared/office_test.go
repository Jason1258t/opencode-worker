package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"forge.local/backend"
	"forge.local/taskpg/pgtest"
	"github.com/jackc/pgx/v5"
)

const rosterPath = "../../../worker/office/example.json"

func TestOfficeOptions(t *testing.T) {
	o := settings{officeProject: "site", roster: rosterPath}
	root := filepath.Join(t.TempDir(), "office")
	for _, tc := range []struct{ name, value string }{
		{"", ""}, {"FS_TEST_READER", ""}, {"FS_TEST_READER", "  "}, {"postgres://private-fixture", ""}, {"FS_TEST_READER", "postgres://private-fixture@%zz"},
	} {
		t.Setenv("FS_TEST_READER", tc.value)
		check(t, o.selectPostgresOffice(tc.name))
		for _, dir := range []string{"", root} {
			o.officeDir = dir
			s, e := o.openOffice(t.Context(), nil)
			if e == nil || s != nil || strings.Contains(e.Error(), "private-fixture") {
				t.Fatal("office config did not fail closed")
			}
			if _, err := os.Stat(filepath.Join(root, "office.db")); !os.IsNotExist(err) {
				t.Fatal("SQLite fallback")
			}
		}
	}
	o = settings{officeProject: "site", roster: rosterPath, officeDir: root}
	s, e := o.openOffice(t.Context(), nil)
	check(t, e)
	defer s.Close()
	_, e = s.Snapshot(t.Context())
	check(t, e)
}

// A dedicated local cluster, the actual CLI and the HTTP panel. No external
// DSN is consulted or passed to the subprocess.
func TestOfficePostgresPanel(t *testing.T) {
	if os.Getenv("FS_TEST_INITDB") != "1" {
		t.Skip("set FS_TEST_INITDB=1 for disposable PostgreSQL")
	}
	for _, key := range []string{"PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS", "PGPASSWORD", "PGPASSFILE"} {
		t.Setenv(key, "")
	}
	dsn := pgtest.Cluster(t)
	if !strings.HasPrefix(dsn, "host=/tmp/forgepg-") || !strings.HasSuffix(dsn, " user=admin") {
		t.Fatal("unexpected test socket")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	owner, err := pgx.Connect(ctx, dsn)
	check(t, err)
	defer owner.Close(context.Background())
	sql, err := os.ReadFile("../../../worker/office/postgres.sql")
	check(t, err)
	_, err = owner.Exec(ctx, string(sql))
	check(t, err)
	_, err = owner.Exec(ctx, `CREATE ROLE test_office_user LOGIN IN ROLE forge_office_runtime;
 CREATE ROLE test_dashboard_user LOGIN IN ROLE forge_office_reader;`)
	check(t, err)
	prefix := strings.TrimSuffix(dsn, " user=admin")
	writer := prefix + " user=test_office_user"
	reader := prefix + " user=test_dashboard_user"

	root := t.TempDir()
	binary := filepath.Join(root, "forge-office")
	build := exec.CommandContext(ctx, "go", "build", "-mod=readonly", "-o", binary, "./cmd/forge-office")
	build.Dir = "../../../worker"
	build.Env = append(os.Environ(), "GOPROXY=off")
	if data, e := build.CombinedOutput(); e != nil {
		t.Fatalf("compile CLI: %v %s", e, data)
	}
	desk := filepath.Join(root, "office")
	run := func(db, actor, input string, extra ...string) (string, error) {
		args := []string{"-config", rosterPath, "-actor", actor, "-dir", desk, "-office-dsn-env", "FS_TEST_OFFICE"}
		cmd := exec.CommandContext(ctx, binary, append(args, extra...)...)
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "FS_TEST_OFFICE=" + db}
		cmd.Stdin = strings.NewReader(input)
		out, e := cmd.CombinedOutput()
		return string(out), e
	}
	order := fmt.Sprintf(`{"project":"site","action":"issue","id":"fact","key":"issue-private","kind":"research","target":"bob","subject":"sensitive-fact","expected":"private-goal","deadline":%q}`, time.Now().UTC().Add(time.Hour).Format(time.RFC3339))
	if out, e := run(reader, "alice", order); e == nil || strings.Contains(out, "test_dashboard_user") {
		t.Fatal("reader accepted as runtime or leaked")
	}
	for i := range 2 {
		out, e := run(writer, "alice", order)
		check(t, e)
		if !strings.Contains(out, `"id":"fact"`) || strings.Contains(out, `"replay":true`) != (i == 1) {
			t.Fatal("CLI replay")
		}
	}
	_, err = run(writer, "bob", `{"project":"site","action":"start","id":"fact","key":"start-private"}`)
	check(t, err)
	draft, err := run(writer, "bob", `{"action":"assignment","id":"fact","project":"site"}`, "-prompt")
	check(t, err)
	if !strings.Contains(draft, "private-goal") || strings.Contains(draft, "test_office_user") {
		t.Fatal("prompt")
	}
	if _, err = os.Stat(filepath.Join(desk, "office.db")); !os.IsNotExist(err) {
		t.Fatal("unexpected local office")
	}

	srv := httptest.NewUnstartedServer(nil)
	defer srv.Close()
	o := settings{officeProject: "site", roster: rosterPath, local: true, driver: "sqlite", data: root, addr: srv.Listener.Addr().String(), grpc: "127.0.0.1:0", events: "127.0.0.1:0"}
	check(t, o.selectPostgresOffice("FS_TEST_DASHBOARD"))
	t.Setenv("FS_TEST_DASHBOARD", writer)
	if src, e := o.openOffice(ctx, nil); e == nil || src != nil {
		t.Fatal("runtime accepted as reader")
	}
	t.Setenv("FS_TEST_DASHBOARD", reader)
	src, err := o.openOffice(ctx, nil)
	check(t, err)
	defer src.Close()
	cfg, _, err := o.config()
	check(t, err)
	cfg.Modules.Operations = src.Snapshot
	svc, err := o.open(ctx)
	check(t, err)
	defer svc.Close()
	app, err := backend.New(cfg, svc, svc)
	check(t, err)
	defer app.Close()
	srv.Config.Handler = app.Panel()
	srv.Start()
	req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v1/operations", nil)
	check(t, err)
	res, err := srv.Client().Do(req)
	check(t, err)
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	check(t, err)
	var data struct {
		ProjectID string
		Orders    []struct{ ID, State string }
	}
	if res.StatusCode != 200 || json.Unmarshal(raw, &data) != nil || data.ProjectID != "site" || len(data.Orders) != 1 || data.Orders[0].ID != "fact" || data.Orders[0].State != "running" {
		t.Fatal("wrong operations projection", res.StatusCode)
	}
	for _, secret := range []string{"issue-private", "start-private", "private-goal", "sensitive-fact", "test_office_user", "test_dashboard_user", "history"} {
		if strings.Contains(string(raw), secret) {
			t.Fatal("private office data in projection")
		}
	}

	plan := filepath.Join(root, "dispatch.json")
	check(t, os.WriteFile(plan, []byte(fmt.Sprintf(`{"uid":%d,"project":"site","supervisor":"supervisor","bindings":[{"actor":"alice","kind":"documentation","subject":"health","adapter":"order-audit"}]}`, os.Geteuid())), 0600))
	audit := fmt.Sprintf(`{"project":"site","action":"issue","id":"health","key":"ask-health","kind":"documentation","target":"alice","subject":"health","expected":"Check local orders","deadline":%q}`, time.Now().UTC().Add(time.Hour).Format(time.RFC3339))
	_, err = run(writer, "supervisor", audit)
	check(t, err)
	for i := range 2 {
		output, e := run(writer, "supervisor", "", "-dispatch", plan)
		check(t, e)
		if strings.Contains(output, `"submitted":["health"]`) != (i == 0) {
			t.Fatal("unexpected audit dispatch")
		}
	}
	output, err := run(writer, "supervisor", "disposable", "-dispatch", plan, "-cache-put", "cache")
	check(t, err)
	if !strings.Contains(output, `"sha256":`) {
		t.Fatal("missing cache receipt")
	}
	var objects int
	check(t, owner.QueryRow(ctx, `select count(*) from forge_office.cache_objects where project='site' and cache='cache'`).Scan(&objects))
	if objects != 1 {
		t.Fatal("cache registry not in PostgreSQL")
	}
	if _, err = os.Stat(filepath.Join(desk, "office.db")); !os.IsNotExist(err) {
		t.Fatal("SQLite fallback during dispatch")
	}
}
