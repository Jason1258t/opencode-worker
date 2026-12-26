package main

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"forge.local/taskpg"
	"forge.local/taskpg/pgtest"
	"github.com/jackc/pgx/v5"
)

type round func(*http.Request) (*http.Response, error)

func (f round) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func fixture(t *testing.T, mode string) (config, map[string]string, endpoints) {
	t.Helper()
	c := config{project: "site", worker: "home", authority: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", tasksRef: strings.Repeat("a", 20), analyticsRef: strings.Repeat("b", 20), storageRef: strings.Repeat("c", 20), panelRole: "panel", workerRole: "runner", analyticsRole: "stats", bucket: "private", artifact: "report", digest: fmt.Sprintf("%x", sha256.Sum256([]byte("data"))), timeout: 3 * time.Second}
	host := c.storageRef + ".supabase.co"
	env := map[string]string{"FS_STORAGE_ENDPOINT": "https://" + host, "FS_STORAGE_BUCKET": "private", "FS_STORAGE_KEY": "sb_secret_fixture"}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("apikey") != "sb_secret_fixture" || r.URL.RawQuery != "" {
			t.Error("unexpected request")
		}
		switch r.URL.Path {
		case "/storage/v1/bucket/private":
			switch mode {
			case "timeout":
				<-r.Context().Done()
				return
			case "redirect":
				http.Redirect(w, r, "/other", 302)
				return
			case "public":
				fmt.Fprint(w, `{"id":"private","public":true}`)
				return
			}
			fmt.Fprint(w, `{"id":"private","public":false}`)
		case "/storage/v1/object/authenticated/private/site/report":
			if mode == "denied" {
				http.Error(w, "secret", 403)
				return
			}
			fmt.Fprint(w, "data")
		default:
			t.Error("unexpected path")
		}
	}))
	t.Cleanup(srv.Close)
	dest, _ := url.Parse(srv.URL)
	return c, env, endpoints{transport: round(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != host || r.URL.Scheme != "https" || mode == "blocked" {
			t.Error("wrong target")
		}
		clone := r.Clone(r.Context())
		clone.URL.Host = dest.Host
		return srv.Client().Transport.RoundTrip(clone)
	})}
}

func TestStorage(t *testing.T) {
	for mode, want := range map[string]string{"ok": "ok", "timeout": "timeout", "public": "bucket_public", "denied": "object_unconfirmed", "digest": "sha256_mismatch", "redirect": "bucket_unconfirmed", "blocked": "destination_mismatch"} {
		t.Run(mode, func(t *testing.T) {
			c, m, e := fixture(t, mode)
			if mode == "timeout" {
				c.timeout = 100 * time.Millisecond
			}
			if mode == "digest" {
				c.digest = strings.Repeat("0", 64)
			}
			if mode == "blocked" {
				m["FS_STORAGE_ENDPOINT"] += ".invalid"
			}
			r := c.run(t.Context(), func(k string) string { return m[k] }, e)
			if r.OK || r.Results[3].Status != want || r.Results[0].Status != "credential_missing" {
				t.Fatal(r)
			}
		})
	}
}

func TestTarget(t *testing.T) {
	ref := strings.Repeat("a", 20)
	good := "postgres://panel@db." + ref + ".supabase.co:5432/postgres?sslmode=verify-full"
	if _, s := databaseTarget(good, ref, "panel", endpoints{}); s != "ok" {
		t.Fatal(s)
	}
	for _, dsn := range []string{strings.Replace(good, "verify-full", "require", 1), strings.Replace(good, ref, strings.Repeat("b", 20), 1), strings.Replace(good, "panel", "postgres", 1), good + "&options=-crole%3Dadmin", strings.Replace(good, "5432", "6432", 1)} {
		if _, s := databaseTarget(dsn, ref, "panel", endpoints{}); s == "ok" {
			t.Fatal("accepted unsafe DSN")
		}
	}
	var out strings.Builder
	if cli(t.Context(), []string{"-password=secret"}, &out) != 2 || strings.Contains(out.String(), "secret") {
		t.Fatal("unsafe diagnostic")
	}
}

func TestCluster(t *testing.T) {
	if os.Getenv("FS_TEST_INITDB") != "1" {
		t.Skip("requires FS_TEST_INITDB=1")
	}
	ctx := t.Context()
	dsn := pgtest.Cluster(t)
	if err := taskpg.Migrate(ctx, dsn); err != nil {
		t.Fatal(err)
	}
	db, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	exec := func(sql string) {
		t.Helper()
		if _, err := db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile("../../../analytics/schema.sql")
	if err != nil {
		t.Fatal(err)
	}
	exec(string(raw))
	exec(`
 CREATE ROLE panel LOGIN; CREATE ROLE runner LOGIN; CREATE ROLE stats LOGIN;
 CREATE ROLE anon; CREATE ROLE authenticated;
 GRANT USAGE ON SCHEMA forge_tasks TO panel,runner;
 GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),forge_tasks.write(text,text,text,jsonb) TO panel,runner;
 INSERT INTO forge_tasks.bindings VALUES('panel','site',NULL),('runner','site','home');
 INSERT INTO forge_tasks.projects(id,root) VALUES('site','');
 GRANT USAGE ON SCHEMA forge_analytics TO stats;
 GRANT SELECT,INSERT ON forge_analytics.events TO stats;`)
	c, m, e := fixture(t, "ok")
	if err := db.QueryRow(ctx, "SELECT authority::text FROM forge_tasks.dataset").Scan(&c.authority); err != nil {
		t.Fatal(err)
	}
	e.socket = strings.TrimPrefix(strings.Fields(dsn)[0], "host=")
	m["FS_PANEL_DB"] = dsn + " user=panel"
	m["FS_WORKER_DB"] = dsn + " user=runner"
	m["FS_ANALYTICS_DSN"] = dsn + " user=stats"
	check := func(panel, worker, analytics string) {
		t.Helper()
		r := c.run(ctx, func(k string) string { return m[k] }, e)
		if r.OK != (panel == "ok" && worker == "ok" && analytics == "ok") || r.Results[0].Status != panel || r.Results[1].Status != worker || r.Results[2].Status != analytics || r.Results[3].Status != "ok" {
			t.Fatal(r)
		}
	}
	check("binding_unconfirmed", "binding_unconfirmed", "ok")
	exec(`CREATE VIEW forge_tasks.preflight_bindings WITH (security_barrier=true) AS
 SELECT project,worker_id FROM forge_tasks.bindings WHERE login=session_user;
 GRANT SELECT ON forge_tasks.preflight_bindings TO panel,runner;`)
	check("ok", "ok", "ok")
	authority := c.authority
	c.authority = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	check("authority_mismatch", "authority_mismatch", "ok")
	c.authority = authority
	exec("GRANT SELECT ON forge_tasks.bindings TO panel; REVOKE INSERT ON forge_analytics.events FROM stats")
	check("grants_invalid", "ok", "grants_invalid")
	exec("REVOKE SELECT ON forge_tasks.bindings FROM panel; GRANT INSERT ON forge_analytics.events TO stats")
	exec("CREATE POLICY extra ON forge_tasks.changes USING (true); DROP POLICY own_read ON forge_analytics.events; CREATE POLICY own_read ON forge_analytics.events FOR SELECT")
	check("rls_invalid", "rls_invalid", "rls_invalid")
	exec("DROP POLICY extra ON forge_tasks.changes; ALTER POLICY own_read ON forge_analytics.events USING (producer=current_user)")
	exec("GRANT USAGE ON SCHEMA forge_tasks TO anon")
	check("schema_exposed", "schema_exposed", "ok")
	exec("REVOKE USAGE ON SCHEMA forge_tasks FROM anon")
	c.worker = "other"
	check("ok", "binding_mismatch", "ok")
	c.worker = "home"
	exec("ALTER SCHEMA forge_tasks OWNER TO panel; ALTER TABLE forge_analytics.events DISABLE ROW LEVEL SECURITY")
	check("privileged_role", "ok", "rls_invalid")
	exec("ALTER TABLE forge_tasks.changes DISABLE ROW LEVEL SECURITY; ALTER ROLE stats BYPASSRLS")
	check("privileged_role", "rls_invalid", "privileged_role")
}
