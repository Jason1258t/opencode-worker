package archive

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"forge.local/exchange"
	"github.com/jackc/pgx/v5"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestInvalidConfig(t *testing.T) {
	for _, v := range []struct {
		dsn string
		ttl time.Duration
	}{
		{"", time.Hour}, {"host=/tmp", -1}, {"host=/tmp", 365*24*time.Hour + 1},
		{"postgres://user:private@127.0.0.1:1/db?sslmode=disable", 0},
		{"postgres://user:private@127.0.0.1:1/db?sslmode=require", 0},
	} {
		if _, err := Open(t.Context(), v.dsn, v.ttl); err != ErrInvalid {
			t.Fatal("unexpected configuration result", err)
		}
	}
}

// Use no ambient database or cluster. The socket directory belongs to just this test.
func cluster(t *testing.T) string {
	t.Helper()
	if os.Getenv("FS_TEST_INITDB") != "1" {
		t.Skip("set FS_TEST_INITDB=1 for disposable PostgreSQL")
	}
	if os.Geteuid() == 0 {
		t.Skip("initdb needs an unprivileged user")
	}
	for _, key := range []string{"PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS", "PGPASSWORD", "PGPASSFILE"} {
		t.Setenv(key, "")
	}
	root, err := os.MkdirTemp("/tmp", "forge-archive-")
	check(t, err)
	t.Cleanup(func() { os.RemoveAll(root) })
	data := filepath.Join(root, "data")
	run := func(tool string, args ...string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, tool, args...)
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C"}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v %s", tool, err, out)
		}
	}
	run("initdb", "-D", data, "-U", "admin", "--auth-local=trust", "--auth-host=reject", "-E", "UTF8", "--no-locale", "--no-sync")
	run("pg_ctl", "-D", data, "-l", filepath.Join(root, "server.log"), "-o", "-c listen_addresses='' -k "+root+" -p 54282", "-w", "start")
	t.Cleanup(func() { run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop") })
	dsn := "host=" + root + " dbname=postgres sslmode=disable port=54282 user="
	run("psql", "-X", "--no-password", "--dbname", dsn+"admin", "-v", "ON_ERROR_STOP=1", "-f", "postgres.sql", "-c", `
 CREATE ROLE ingest LOGIN;
 CREATE ROLE panel LOGIN;
 GRANT forge_archive_runtime TO ingest;
 GRANT forge_archive_reader TO panel;`)
	return dsn
}

func TestPostgres(t *testing.T) {
	dsn := cluster(t)
	ctx := t.Context()
	writer, err := Open(ctx, dsn+"ingest", 0)
	check(t, err)
	defer writer.Close()
	reader, err := OpenReader(ctx, dsn+"panel")
	check(t, err)
	defer reader.Close()
	t.Run("roles", func(t *testing.T) {
		for _, wrong := range []string{"admin", "panel"} {
			if s, err := Open(ctx, dsn+wrong, 0); err != ErrUnavailable {
				if s != nil {
					s.Close()
				}
				t.Fatal("unexpected writer role", wrong, err)
			}
		}
		if _, err := OpenReader(ctx, dsn+"ingest"); err != ErrUnavailable {
			t.Fatal("wrong reader role", err)
		}
		if err := reader.Apply(ctx, exchange.Event{}); err != ErrDenied {
			t.Fatal("reader writes", err)
		}
		if _, err := reader.PruneProject(ctx, "site"); err != ErrDenied {
			t.Fatal("reader prunes", err)
		}
		if _, err := reader.Get(ctx, "site", "a"); err != ErrDenied {
			t.Fatal("reader gets internal state", err)
		}
		role, err := pgx.Connect(ctx, dsn+"panel")
		check(t, err)
		defer role.Close(ctx)
		for _, table := range []string{"states", "cursors"} {
			if _, err = role.Exec(ctx, "SELECT * FROM forge_archive."+table); err == nil {
				t.Fatal("panel role sees private table", table)
			}
		}
	})
	now := time.Now().UTC().Truncate(time.Second).Add(987654321 * time.Nanosecond)
	item := func(project, id, state string, rev uint64, age time.Duration) exchange.Event {
		return exchange.Event{Project: project, ID: id, To: "review", Kind: "audit", State: state, Revision: rev, At: now.Add(-age)}
	}
	t.Run("atomic_ordering", func(t *testing.T) {
		queued := item("site", "a", "pending", 1, 100*time.Hour)
		check(t, writer.Apply(ctx, queued))
		next := item("site", "a", "unknown", 9, 85*time.Hour)
		check(t, writer.Apply(ctx, next))
		check(t, writer.Apply(ctx, queued))
		replay := next
		replay.At = now
		check(t, writer.Apply(ctx, replay))
		got, err := writer.Get(ctx, "site", "a")
		check(t, err)
		if got != next {
			t.Fatal("unexpected replay mutation", got, next)
		}
		done := item("site", "a", "done", 10, 47*time.Hour)
		invalid := done
		invalid.To = "wrong"
		if err = writer.Apply(ctx, invalid); err != ErrConflict {
			t.Fatal(err)
		}
		check(t, writer.Apply(ctx, done))
		got, err = writer.Get(ctx, "site", "a")
		check(t, err)
		if got != done {
			t.Fatal("conflict consumed revision or rounded timestamp", got)
		}
		if err = writer.Apply(ctx, item("site", "a", "unknown", 11, 0)); err != ErrConflict {
			t.Fatal("terminal reversed", err)
		}
		check(t, writer.Apply(ctx, item("site", "b", "expired", 11, 49*time.Hour)))
		check(t, writer.Apply(ctx, item("site", "c", "pending", 12, 72*time.Hour)))
		check(t, writer.Apply(ctx, item("site", "d", "unknown", 13, 72*time.Hour)))
		check(t, writer.Apply(ctx, item("other", "a", "done", math.MaxUint64, time.Hour)))
		got, err = writer.Get(ctx, "other", "a")
		check(t, err)
		if got.Revision != math.MaxUint64 {
			t.Fatal(got)
		}
		if err = writer.Apply(ctx, item("site", "bad", "made-up", 14, 0)); err != ErrInvalid {
			t.Fatal(err)
		}
		list, err := reader.List(ctx, "site", 3)
		check(t, err)
		if len(list) != 3 || list[0].ID != "d" || list[1].ID != "c" || list[2].ID != "b" {
			t.Fatal(list)
		}
		for _, limit := range []int{0, 201} {
			if _, err = reader.List(ctx, "site", limit); err != ErrInvalid {
				t.Fatal(err)
			}
		}
		sum, err := reader.Summary(ctx, "site")
		check(t, err)
		if len(sum) != 4 || sum[0].State != "done" || sum[0].Total != 1 || sum[0].OldestAt != done.At.Truncate(time.Microsecond) {
			t.Fatal(sum)
		}
	})
	t.Run("retention", func(t *testing.T) {
		check(t, writer.Apply(ctx, item("ttl", "a", "done", 10, 47*time.Hour)))
		check(t, writer.Apply(ctx, item("ttl", "b", "expired", 11, 49*time.Hour)))
		check(t, writer.Apply(ctx, item("ttl", "c", "pending", 12, 72*time.Hour)))
		check(t, writer.Apply(ctx, item("ttl", "d", "unknown", 13, 72*time.Hour)))
		check(t, writer.Apply(ctx, item("ttl", "e", "done", 14, 3*24*time.Hour)))
		check(t, writer.Apply(ctx, item("ttl", "e", "done", 15, 0))) // must not postpone expiry
		n, err := writer.PruneProject(ctx, "ttl")
		check(t, err)
		if n != 2 {
			t.Fatal("expected pruning old done and expired", n)
		}
		check(t, writer.Apply(ctx, item("ttl", "b", "pending", 2, 0)))
		check(t, writer.Apply(ctx, item("ttl", "e", "done", 15, 0)))
		for _, id := range []string{"b", "e"} {
			if _, err = writer.Get(ctx, "ttl", id); err != ErrNotFound {
				t.Fatal("resurrection", id, err)
			}
		}
		for _, id := range []string{"a", "c", "d"} {
			if _, err = writer.Get(ctx, "ttl", id); err != nil {
				t.Fatal("missing unresolved or recent", id, err)
			}
		}
		tag, err := writer.pool.Exec(ctx, "DELETE FROM forge_archive.states WHERE state IN ('pending','unknown')")
		check(t, err)
		if tag.RowsAffected() != 0 {
			t.Fatal("unresolved records not protected by RLS")
		}
	})
	t.Run("custom_ttl_restart", func(t *testing.T) {
		short, err := Open(ctx, dsn+"ingest", time.Second)
		check(t, err)
		defer short.Close()
		check(t, writer.Apply(ctx, item("restart", "e", "done", 15, 72*time.Hour)))
		n, err := writer.PruneProject(ctx, "restart")
		check(t, err)
		if n != 1 {
			t.Fatal(n)
		}
		check(t, short.Apply(ctx, item("restart", "e", "done", 15, 0)))
		if _, err = short.Get(ctx, "restart", "e"); err != ErrNotFound {
			t.Fatal("cursor lost on reopen")
		}
		for i := 1; i <= 12; i++ {
			check(t, short.Apply(ctx, item("batch", fmt.Sprint("e", i), "done", uint64(i), time.Minute)))
		}
		view, err := reader.List(ctx, "batch", 2)
		check(t, err)
		if len(view) != 2 || view[0].Revision != 12 || view[1].Revision != 11 {
			t.Fatal("non-numeric order", view)
		}
		for _, project := range []string{"team-a", "team-b"} {
			check(t, writer.Apply(ctx, item(project, "a", "done", 1, time.Hour)))
		}
		n, err = short.PruneProject(ctx, "batch")
		check(t, err)
		if n != 12 {
			t.Fatal("unexpected scoped deletion count", n)
		}
		for _, project := range []string{"team-a", "team-b"} {
			if _, err = short.Get(ctx, project, "a"); err != nil {
				t.Fatal("pruned unrelated project", project, err)
			}
		}
		for _, project := range []string{"", "*", "invalid.id"} {
			if _, err = short.PruneProject(ctx, project); err != ErrInvalid {
				t.Fatal("accepted invalid prune target", project, err)
			}
		}
		n, err = short.PruneProject(ctx, "batch")
		check(t, err)
		if n != 0 {
			t.Fatal("duplicate prune", n)
		}
	})

	t.Run("disconnect_and_replay", func(t *testing.T) {
		admin, err := pgx.Connect(ctx, dsn+"admin")
		check(t, err)
		defer admin.Close(ctx)
		e := item("restart-attempt", "one", "unknown", 1, time.Minute)
		check(t, writer.Apply(ctx, e))
		_, err = admin.Exec(ctx, "alter role ingest nologin")
		check(t, err)
		_, err = admin.Exec(ctx, "select pg_terminate_backend(pid,2000) from pg_stat_activity where usename='ingest'")
		check(t, err)
		terminal := item(e.Project, e.ID, "done", 2, 0)
		if err = writer.Apply(ctx, terminal); err != ErrUnavailable {
			t.Fatal("unconfirmed event succeeded", err)
		}
		before, err := reader.List(ctx, e.Project, 1)
		check(t, err)
		if len(before) != 1 || before[0] != e {
			t.Fatal("lost prior state", before)
		}
		_, err = admin.Exec(ctx, "alter role ingest login")
		check(t, err)
		check(t, writer.Apply(ctx, terminal))
		check(t, writer.Apply(ctx, e))
		after, err := reader.List(ctx, e.Project, 1)
		check(t, err)
		if len(after) != 1 || after[0] != terminal {
			t.Fatal("replay did not converge", after)
		}
	})
}
