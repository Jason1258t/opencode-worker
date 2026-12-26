package analytics

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// Opt-in. Use a disposable cluster, never a DSN from the environment.
func TestPostgres(t *testing.T) {
	if os.Getenv("FS_TEST_INITDB") != "1" {
		t.Skip("set FS_TEST_INITDB=1 for disposable PostgreSQL")
	}
	root, err := os.MkdirTemp("/tmp", "forgepg-")
	must(t, err)
	defer os.RemoveAll(root)
	data := filepath.Join(root, "data")
	run := func(tool string, args ...string) {
		t.Helper()
		cmd := exec.Command(tool, args...)
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s %v %s", tool, err, out)
		}
	}
	run("initdb", "-D", data, "-U", "admin", "--auth-local=trust", "--auth-host=reject", "-E", "UTF8")
	run("pg_ctl", "-D", data, "-l", filepath.Join(root, "cluster.log"), "-o", "-h '' -k "+root+" -p 54282", "-w", "start")
	defer run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	dsn := "host=" + root + " dbname=postgres sslmode=disable port=54282 user="
	admin, err := pgx.Connect(ctx, dsn+"admin")
	must(t, err)
	defer admin.Close(ctx)
	schema, err := os.ReadFile("schema.sql")
	must(t, err)
	_, err = admin.Exec(ctx, string(schema))
	must(t, err)
	_, err = admin.Exec(ctx, `CREATE ROLE sender LOGIN; CREATE ROLE other LOGIN;
 GRANT USAGE ON SCHEMA forge_analytics TO sender,other;
 GRANT SELECT, INSERT ON forge_analytics.events TO sender,other;`)
	must(t, err)
	s := tempStore(t)
	for _, e := range fixtures(t) {
		must(t, s.Record(ctx, e))
	}
	n, err := s.Flush(ctx, dsn+"sender", 50)
	must(t, err)
	if n != 3 {
		t.Fatal(n)
	}
	if _, err = s.Flush(ctx, dsn+"other", 50); err != ErrDestination {
		t.Fatal("destination change accepted", err)
	}
	// Simulate process loss after server commit, before saving the local ack.
	_, err = s.db.Exec("UPDATE events SET sent=0")
	must(t, err)
	n, err = s.Flush(ctx, dsn+"sender", 50)
	must(t, err)
	if n != 3 {
		t.Fatal(n)
	}
	visible, err := PostgresSummary(ctx, dsn+"other")
	must(t, err)
	if len(visible.Items) != 0 {
		t.Fatal("summary leaks cross-producer data")
	}
	other, err := pgx.Connect(ctx, dsn+"other")
	must(t, err)
	defer other.Close(ctx)
	var count int
	must(t, other.QueryRow(ctx, "SELECT count(*) FROM forge_analytics.events").Scan(&count))
	if count != 0 {
		t.Fatal("RLS cross-reader", count)
	}
	var raw string
	must(t, admin.QueryRow(ctx, "SELECT payload::text FROM forge_analytics.events WHERE event_id='request-1'").Scan(&raw))
	if _, err = other.Exec(ctx, "INSERT INTO forge_analytics.events(producer,event_id,payload) VALUES('sender','request-1',$1)", raw); err == nil {
		t.Fatal("RLS cross-writer")
	}
	if _, err = other.Exec(ctx, `INSERT INTO forge_analytics.events(event_id,payload) VALUES('request-1',$1::jsonb || '{"prompt":"forbidden"}'::jsonb)`, raw); err == nil {
		t.Fatal("extra payload")
	}
	_, err = other.Exec(ctx, `INSERT INTO forge_analytics.events(event_id,payload) VALUES('request-1',$1::jsonb)`, raw)
	must(t, err)
	must(t, admin.QueryRow(ctx, "SELECT count(*) FROM forge_analytics.events WHERE producer='sender'").Scan(&count))
	if count != 3 {
		t.Fatal(count)
	}
	for i := int64(1); i <= 20; i++ {
		e := fixtures(t)[1]
		e.ID = fmt.Sprintf("event-%02d", i)
		e.CallID = e.ID
		e.Model = "example/lm+tools@v1~r"
		e.TTFTMs = &i
		e.OutputTokens = &i
		must(t, s.Record(ctx, e))
	}
	n, err = s.Flush(ctx, dsn+"sender", 50)
	must(t, err)
	if n != 20 {
		t.Fatal(n)
	}
	local, err := s.Summary(ctx)
	must(t, err)
	remote, err := PostgresSummary(ctx, dsn+"sender")
	must(t, err)
	if !reflect.DeepEqual(local, remote) {
		t.Fatal(local, remote)
	}
	path := filepath.Join(root, "panel.json")
	must(t, remote.Export(path))
	x := tempStore(t)
	e := fixtures(t)[0]
	e.Model = "different"
	must(t, x.Record(ctx, e))
	if _, err = x.Flush(ctx, dsn+"sender", 10); err != ErrConflict {
		t.Fatal("conflicting key", err)
	}
	n, err = x.Pending(ctx)
	must(t, err)
	if n != 1 {
		t.Fatal(n)
	}
}
