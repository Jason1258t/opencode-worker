package worker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
	"forge.local/taskpg/pgtest"
	"forge.local/worker/config"
	"github.com/jackc/pgx/v5"
)

// Terminate the real worker process between a successful PostgreSQL commit
// and delivery of the grant to the supervisor. Leave its checkpoint untouched.
type exitAfterAcquire struct{ *taskpg.Store }

const acquiredExit = 46

func (db exitAfterAcquire) Acquire(ctx context.Context, w ts.Write, c ts.Claim) (ts.Grant, error) {
	g, err := db.Store.Acquire(ctx, w, c)
	if err == nil && g.Claim == c && g.Fence != "" {
		os.Exit(acquiredExit)
	}
	return g, err
}

func TestRecoverUnstartedPostgresAfterRestart(t *testing.T) {
	args := os.Args
	if len(args) >= 4 && args[len(args)-3] == "--" && args[len(args)-2] == "fs-unstarted-postgres" {
		unstartedPostgresProcess(t, args[len(args)-1])
		return
	}
	if os.Getenv("FS_TEST_INITDB") != "1" {
		t.Skip("set FS_TEST_INITDB=1 for disposable PostgreSQL")
	}
	for _, entry := range os.Environ() {
		if name, _, _ := strings.Cut(entry, "="); strings.HasPrefix(name, "PG") {
			t.Setenv(name, "")
		}
	}
	t.Setenv("HOME", t.TempDir())
	t.Setenv("FS_PROJECTS_DIR", "")
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Second)
	defer cancel()
	dsn := pgtest.Cluster(t)
	must(t, taskpg.Migrate(ctx, dsn))
	admin, err := pgx.Connect(ctx, dsn)
	must(t, err)
	defer admin.Close(ctx)
	_, err = admin.Exec(ctx, `
 CREATE ROLE panel LOGIN;
 CREATE ROLE machine LOGIN;
 GRANT USAGE ON SCHEMA forge_tasks TO panel,machine;
 GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),forge_tasks.write(text,text,text,jsonb) TO panel,machine;
 INSERT INTO forge_tasks.bindings VALUES ('panel','site',NULL),('machine','site','home');`)
	must(t, err)
	socket := strings.TrimSuffix(dsn, " user=admin")
	panel, err := taskpg.Open(ctx, socket+" user=panel")
	must(t, err)
	defer panel.Close()
	write := func(key string) ts.Write { return ts.Write{ActorID: "editor", IdempotencyKey: key} }
	_, err = panel.RegisterProject(ctx, write("project"), "site", "")
	must(t, err)
	parent, err := panel.Create(ctx, write("parent"), "site", ts.Fields{Title: "ACCEPT"})
	must(t, err)
	child, err := panel.Create(ctx, write("child"), "site", ts.Fields{Title: "next", DependsOn: []string{parent.TaskID}})
	must(t, err)
	child, err = panel.Enqueue(ctx, write("enqueue-child"), child.Key, child.Revision)
	must(t, err)
	parent, err = panel.Enqueue(ctx, write("enqueue-parent"), parent.Key, parent.Revision)
	must(t, err)

	// Reuse the fixed Git profile and checkout only. The worker must select
	// PostgreSQL from YAML on both restarts, with no TaskService injection.
	_, repo := queuedDelivery(t)
	dir := filepath.Dir(repo)
	path := filepath.Join(dir, "worker.yaml")
	data, err := os.ReadFile(path)
	must(t, err)
	profile := strings.Replace(string(data), "driver: sqlite\n  path: tasks.db", "driver: postgres\n  dsnRef: env:FS_WORKER_DB", 1)
	must(t, os.WriteFile(path, []byte(profile), 0600))
	bin, err := os.Executable()
	must(t, err)
	run := func(phase string) {
		t.Helper()
		cmd := exec.CommandContext(ctx, bin, "-test.run=^TestRecoverUnstartedPostgresAfterRestart$", "--", "fs-unstarted-postgres", phase)
		cmd.Dir = dir
		cmd.Env = []string{"HOME=" + dir, "PATH=/usr/bin:/bin", "FS_WORKER_DB=" + socket + " user=machine", "GORACE=atexit_sleep_ms=0"}
		out, err := cmd.CombinedOutput()
		if phase == "claim" {
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != acquiredExit {
				t.Fatalf("expected exit after Acquire, got %v: %s", err, out)
			}
		} else if err != nil {
			t.Fatalf("restart: %v: %s", err, out)
		}
	}
	run("claim")
	var id string
	var until time.Time
	must(t, admin.QueryRow(ctx, `SELECT id,(admission->>'ValidUntil')::timestamptz FROM forge_tasks.attempts
 WHERE task=$1 AND outcome IS NULL`, parent.TaskID).Scan(&id, &until))
	lookup := func(want string) ts.Resolution {
		t.Helper()
		got, err := panel.Lookup(ctx, parent.Key, parent.Generation, id)
		must(t, err)
		if got.Status != want {
			t.Fatalf("Lookup: got %q, want %q", got.Status, want)
		}
		return got
	}
	lookup("active")
	if os.Getenv("FS_TEST_WAIT_EXPIRY") == "1" {
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Until(until) + 100*time.Millisecond):
		}
	} else {
		// Fast CI path. Change only this fixture's grant in our private cluster.
		_, err = admin.Exec(ctx, `UPDATE forge_tasks.attempts SET admission=admission||
 jsonb_build_object('ValidUntil',clock_timestamp()-interval '1 minute') WHERE id=$1`, id)
		must(t, err)
	}
	lookup("unknown")
	for range 2 {
		run("recover")
		res := lookup("finished")
		if res.Outcome == nil || *res.Outcome != (ts.Outcome{Status: "failed", ReportID: "r" + id}) {
			t.Fatal("wrong canonical outcome", res)
		}
		got, err := panel.Get(ctx, parent.Key)
		must(t, err)
		if got.Status != "failed" || got.Revision != parent.Revision+2 || got.Generation != parent.Generation {
			t.Fatal("unexpected parent state", got)
		}
		got, err = panel.Get(ctx, child.Key)
		must(t, err)
		if got.Status != "blocked" || got.Revision != child.Revision || got.Generation != child.Generation {
			t.Fatal("dependent was modified", got)
		}
		var once bool
		must(t, admin.QueryRow(ctx, `SELECT (SELECT count(*) FROM forge_tasks.attempts)=1
 AND count(*)=2 AND count(*) FILTER (WHERE request->>0='acquire')=1
 AND count(*) FILTER (WHERE request->>0='fail-unstarted')=1
 FROM forge_tasks.intents WHERE login='machine'`).Scan(&once))
		if !once {
			t.Fatal("expected exactly one Acquire and one FailUnstarted")
		}
	}
}

func unstartedPostgresProcess(t *testing.T, phase string) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	path, err := config.Path("worker.yaml")
	must(t, err)
	cfg, err := config.Load(path)
	must(t, err)
	dsn, err := cfg.DataSecret("postgres")
	must(t, err)
	if cfg.Tasks.Driver != "postgres" || !regexp.MustCompile(`^host=/tmp/forgepg-[0-9]+ port=5432 dbname=postgres sslmode=disable user=machine$`).MatchString(dsn) {
		t.Fatal("expected isolated PostgreSQL")
	}
	if phase == "claim" {
		db, err := taskpg.Open(ctx, dsn)
		must(t, err)
		defer db.Close()
		w, err := Open(ctx, cfg, Ports{Tasks: exitAfterAcquire{db.ForWorker(cfg.Worker.ID)}})
		must(t, err)
		w.Close()
		t.Fatal("worker never acquired a task")
	}
	if phase != "recover" {
		t.Fatal("unexpected child phase")
	}
	w, err := Open(ctx, cfg, Ports{})
	must(t, err)
	defer w.Close()
	// Open reconciles the unknown grant. The next normal scheduler tick
	// verifies the pre-launch checkpoint and resolves the interrupted claim.
	for range 2 {
		must(t, w.tick(ctx))
	}
	s := w.Status()
	if s.Paused || s.Reserved != 0 || s.Active != 0 || s.Blocked != 1 || s.Queued != 0 || len(w.durable.Attempts) != 1 {
		t.Fatalf("unexpected worker state: %+v", s)
	}
	a := w.durable.Attempts[0]
	if a.Stage != "closed" || a.Status != "failed" || a.ReportID != "r"+a.Claim.AttemptID ||
		a.Workspace != "" || !a.Started.IsZero() || a.SessionID != "" || len(w.supervisor.jobs) != 0 {
		t.Fatal("unexpected execution or missing closure")
	}
	report, err := w.ports.Reports.Get(ctx, a.Claim.ProjectID, a.ReportID)
	must(t, err)
	if report.AttemptID != a.Claim.AttemptID || report.Verification != "blocked" || report.PackageID != "" {
		t.Fatal("unexpected report", report)
	}
}
