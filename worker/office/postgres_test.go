package office

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/taskpg/pgtest"
	"github.com/jackc/pgx/v5"
)

func pgCheck(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type pgOfficeTest struct {
	owner  *pgx.Conn
	appDSN string
	root   string
}

func (p pgOfficeTest) open(t *testing.T) *Store {
	t.Helper()
	s, err := OpenPostgres(t.Context(), p.root, roster(t), p.appDSN)
	pgCheck(t, err)
	t.Cleanup(func() { pgCheck(t, s.Close()) })
	return s
}

func (p pgOfficeTest) exec(t *testing.T, statement string) {
	t.Helper()
	_, err := p.owner.Exec(t.Context(), statement)
	pgCheck(t, err)
}

// Only the test's own private Unix socket is used. Admin sets up the schema
// and verifies committed rows. Every office operation runs as an ordinary login.
func TestPostgresOffice(t *testing.T) {
	if os.Getenv("FS_TEST_INITDB") != "1" {
		t.Skip("set FS_TEST_INITDB=1 for disposable PostgreSQL")
	}
	for _, key := range []string{"PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS", "PGPASSWORD", "PGPASSFILE"} {
		t.Setenv(key, "")
	}
	dsn := pgtest.Cluster(t)
	if !strings.HasPrefix(dsn, "host=/tmp/forgepg-") || !strings.HasSuffix(dsn, " user=admin") {
		t.Fatal("expected a disposable pgtest socket")
	}
	owner, err := pgx.Connect(t.Context(), dsn)
	pgCheck(t, err)
	t.Cleanup(func() { owner.Close(context.Background()) })
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "psql", "-X", "--no-password", "-v", "ON_ERROR_STOP=1", "--dbname", dsn, "-f", "postgres.sql")
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C"}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("postgres.sql: %v\n%s", err, out)
	}
	p := pgOfficeTest{owner: owner, appDSN: strings.TrimSuffix(dsn, " user=admin") + " user=forge_office_app", root: filepath.Join(t.TempDir(), "office")}
	p.exec(t, `CREATE ROLE forge_office_app LOGIN NOSUPERUSER NOBYPASSRLS;
 GRANT forge_office_runtime TO forge_office_app;
 CREATE ROLE forge_reader_app LOGIN NOSUPERUSER NOBYPASSRLS;
 GRANT forge_office_reader TO forge_reader_app`)

	t.Run("parallel_writers", p.writers)
	t.Run("independent_orders", p.parallel)
	t.Run("single_order", p.race)
	t.Run("memory", p.memory)
	t.Run("dispatch_reconciliation", p.reconcile)
	t.Run("skip_locked", p.skipLocked)
	t.Run("periodic", func(t *testing.T) { checkPeriodicConcurrent(t, p.open(t), p.open(t)) })
	t.Run("reader", p.reader)
	t.Run("outage", p.outage)
	t.Run("authority", p.authority)
	matches, err := filepath.Glob(filepath.Join(p.root, "office.db*"))
	pgCheck(t, err)
	if len(matches) != 0 {
		t.Fatal("unexpected SQLite files", matches)
	}
}

func (p pgOfficeTest) writers(t *testing.T) {
	const workers, perWorker = 8, 32
	stores := make([]*Store, workers)
	for i := range stores {
		stores[i] = p.open(t)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i, s := range stores {
		wg.Go(func() {
			<-start
			for j := range perWorker {
				r := issue(fmt.Sprintf("burst-%d-%d", i, j), "research", "bob", "topic")
				r.Project = "site"
				for pass, client := range []*Store{s, stores[(i+1)%workers]} {
					out, err := client.Do(ctx, "alice", r)
					if err != nil || out.Replay != (pass == 1) || out.Order == nil || out.Order.ID != r.ID || len(out.Order.History) != 1 {
						t.Errorf("issue %s pass %d: %+v %v", r.ID, pass, out, err)
						return
					}
				}
			}
		})
	}
	begin := time.Now()
	close(start)
	wg.Wait()
	elapsed := time.Since(begin)
	var orders, intents, connections int
	pgCheck(t, p.owner.QueryRow(ctx, `SELECT
  (SELECT count(*) FROM forge_office.orders WHERE project='site' AND id LIKE 'burst-%'),
  (SELECT count(*) FROM forge_office.intents WHERE project='site' AND key LIKE 'burst-%'),
  (SELECT count(*) FROM pg_stat_activity WHERE usename='forge_office_app')`).Scan(&orders, &intents, &connections))
	if orders != workers*perWorker || intents != orders || connections < workers {
		t.Fatalf("orders=%d intents=%d connections=%d", orders, intents, connections)
	}
	t.Logf("%d independent sessions, %d orders and %d cross-session replays in %s", connections, orders, intents, elapsed)
}

// Establish an actual wait on one row, then commit a second transition for
// the same participant in the same project before releasing the first lock.
func (p pgOfficeTest) parallel(t *testing.T) {
	a, b := p.open(t), p.open(t)
	for _, id := range []string{"locked", "free"} {
		ok(t, a, "alice", issue(id, "research", "bob", "topic"))
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	tx, err := p.owner.Begin(ctx)
	pgCheck(t, err)
	defer tx.Rollback(context.Background())
	var locked string
	pgCheck(t, tx.QueryRow(ctx, "SELECT id FROM forge_office.orders WHERE project='site' AND id='locked' FOR UPDATE").Scan(&locked))
	do := func(ctx context.Context, s *Store, id string) error {
		r := edit(id, "start")
		r.Project = "site"
		v, err := s.Do(ctx, "bob", r)
		if err == nil && (v.Order == nil || v.Order.State != "running") {
			return errors.New("missing running order")
		}
		return err
	}
	done := make(chan error, 1)
	go func() { done <- do(ctx, a, locked) }()
	for {
		if _, err = tx.Exec(ctx, "SELECT pg_stat_clear_snapshot()"); err != nil {
			t.Fatal(err)
		}
		var waiting bool
		pgCheck(t, tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
    WHERE usename='forge_office_app' AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))`).Scan(&waiting))
		if waiting {
			break
		}
		select {
		case e := <-done:
			t.Fatalf("first writer returned without waiting: %v", e)
		case <-ctx.Done():
			t.Fatal("no PostgreSQL lock wait observed")
		case <-time.After(5 * time.Millisecond):
		}
	}
	other, stop := context.WithTimeout(ctx, 2*time.Second)
	defer stop()
	pgCheck(t, do(other, b, "free"))
	select {
	case err := <-done:
		t.Fatalf("first writer finished before unlock: %v", err)
	default:
	}
	pgCheck(t, tx.Rollback(ctx))
	pgCheck(t, <-done)
}

func (p pgOfficeTest) race(t *testing.T) {
	clients := make([]*Store, 8)
	for i := range clients {
		clients[i] = p.open(t)
	}
	r := issue("race", "research", "bob", "topic")
	r.Project = "site"
	for _, phase := range []string{"issue", "start"} {
		var wins atomic.Int32
		gate := make(chan struct{})
		var wg sync.WaitGroup
		for i, s := range clients {
			wg.Go(func() {
				req, actor := r, "alice"
				if phase == "start" {
					req = edit(r.ID, "start")
					req.Project = "site"
					req.Key = fmt.Sprintf("take-%d", i)
					actor = "bob"
				}
				<-gate
				out, err := s.Do(t.Context(), actor, req)
				if phase == "start" && errors.Is(err, ErrConflict) {
					return
				}
				if err != nil || out.Order == nil || out.Replay && phase != "issue" {
					t.Errorf("%s: %+v %v", phase, out, err)
					return
				}
				if !out.Replay {
					wins.Add(1)
				}
			})
		}
		close(gate)
		wg.Wait()
		if wins.Load() != 1 {
			t.Fatalf("%s: %d committed transitions", phase, wins.Load())
		}
	}
	out := ok(t, clients[0], "alice", r)
	if !out.Replay || out.Order.State != "running" || len(out.Order.History) != 2 {
		t.Fatal(out)
	}
	r.Subject = "changed"
	fails(t, clients[1], "alice", r, ErrKeyReuse)
}

func (p pgOfficeTest) memory(t *testing.T) {
	a, b := p.open(t), p.open(t)
	remember(t, a, "alice", "private", "personal", "own", false)
	remember(t, a, "alice", "team", "department", "shared", false)
	remember(t, a, "alice", "global", "project", "visible", false)
	for _, tc := range []struct {
		actor, project string
		count          int
	}{
		{"alice", "site", 3}, {"bob", "site", 2}, {"qa", "site", 1}, {"alice", "other", 0},
	} {
		got := ok(t, b, tc.actor, Request{Action: "search", Project: tc.project}).Notes
		if len(got) != tc.count {
			t.Fatalf("%+v: %v", tc, got)
		}
	}
	if len(ok(t, b, "bob", Request{Action: "search", Query: "own"}).Notes) > 0 {
		t.Fatal("personal memory exposed")
	}
	fails(t, b, "bob", Request{Action: "search", Project: "other"}, ErrDenied)
}

// Simulate an interruption after the adapter's durable receipt, before the
// office has acknowledged the final state. A new process must only reconcile.
func (p pgOfficeTest) reconcile(t *testing.T) {
	s := p.open(t)
	q := plan()
	q.Audits = nil
	ok(t, s, "supervisor", issue("sweep", "cleanup", "janitor", "cache"))
	p.exec(t, `CREATE FUNCTION forge_office.fail_submit() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
  IF NEW.id='sweep' AND NEW.body->>'state'='submitted' THEN
   RAISE EXCEPTION 'fixture lost final transition';
  END IF;
  RETURN NEW;
 END; $$;
 CREATE TRIGGER lose_submit BEFORE UPDATE OF body ON forge_office.orders
 FOR EACH ROW EXECUTE FUNCTION forge_office.fail_submit()`)
	calls := 0
	adapters := s.LocalAdapters()
	adapters["cache-cleanup"] = func(ctx context.Context, j Job) (Finding, error) {
		calls++
		var state string
		err := p.owner.QueryRow(ctx, `SELECT body->>'state' FROM forge_office.orders WHERE project=$1 AND id=$2`, j.Project, j.ID).Scan(&state)
		if err != nil || state != "unknown" {
			t.Errorf("missing pre-effect checkpoint: %q %v", state, err)
		}
		return Finding{Text: "checked", Evidence: "receipt1"}, nil
	}
	r, err := s.Dispatch(t.Context(), "supervisor", q, adapters)
	pgCheck(t, err)
	if len(r.Unknown) != 1 || r.Unknown[0] != "sweep" || calls != 1 {
		t.Fatalf("expected unresolved sweep, got %+v (%d calls)", r, calls)
	}
	var witnesses int
	pgCheck(t, p.owner.QueryRow(t.Context(), `SELECT count(*) FROM forge_office.office_dispatch_receipts WHERE project='site' AND order_id='sweep'`).Scan(&witnesses))
	if witnesses != 1 {
		t.Fatalf("%d persisted receipts", witnesses)
	}
	p.exec(t, "DROP TRIGGER lose_submit ON forge_office.orders")
	pgCheck(t, s.Close())
	fresh := p.open(t)
	r, err = fresh.Dispatch(t.Context(), "supervisor", q, adapters)
	pgCheck(t, err)
	if len(r.Recovered) != 1 || r.Recovered[0] != "sweep" || calls != 1 {
		t.Fatal(r, calls)
	}
	r, err = fresh.Dispatch(t.Context(), "supervisor", q, adapters)
	pgCheck(t, err)
	if len(r.Submitted)+len(r.Unknown) != 0 || calls != 1 {
		t.Fatal("duplicate dispatch", r, calls)
	}
	order := ok(t, fresh, "supervisor", Request{Action: "show", ID: "sweep"}).Order
	if order.State != "submitted" || len(order.History) != 4 || order.History[3].Evidence != "receipt1" {
		t.Fatal(order)
	}
	ok(t, fresh, "supervisor", edit("sweep", "approve"))
}

func (p pgOfficeTest) outage(t *testing.T) {
	s := p.open(t)
	req := issue("connection", "research", "bob", "topic")
	req.Project = "site"
	ok(t, s, "alice", req)
	// Refuse the application login and disconnect only those sessions in this
	// disposable cluster. A fallback to a local ledger would fork the authority.
	p.exec(t, "ALTER ROLE forge_office_app NOLOGIN")
	defer p.exec(t, "ALTER ROLE forge_office_app LOGIN")
	p.exec(t, `SELECT pg_terminate_backend(pid,2000) FROM pg_stat_activity WHERE usename='forge_office_app'`)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	start := edit(req.ID, "start")
	start.Project = "site"
	if _, err := s.Do(ctx, "bob", start); err == nil {
		t.Fatal("write succeeded while offline")
	}
	if fallback, err := OpenPostgres(t.Context(), p.root, roster(t), p.appDSN); err == nil {
		fallback.Close()
		t.Fatal("OpenPostgres silently succeeded while offline")
	}
	p.exec(t, "ALTER ROLE forge_office_app LOGIN")
	fresh := p.open(t)
	replay := ok(t, fresh, "alice", req)
	if !replay.Replay || replay.Order.State != "issued" || len(replay.Order.History) != 1 {
		t.Fatal("state forked", replay)
	}
	if out := ok(t, fresh, "bob", start); out.Replay || out.Order.State != "running" {
		t.Fatal(out)
	}
}

func (p pgOfficeTest) reader(t *testing.T) {
	writer := p.open(t)
	r := issue("redaction", "research", "bob", "private-topic")
	r.Expected = "internal instructions"
	ok(t, writer, "alice", r)
	cfg := roster(t)
	ctx := t.Context()
	dsn := strings.TrimSuffix(p.appDSN, " user=forge_office_app") + " user=forge_reader_app"
	if s, err := OpenPostgres(ctx, p.root, cfg, dsn); err == nil {
		s.Close()
		t.Fatal("reader accepted as writer")
	}
	if s, err := OpenPostgresReader(ctx, cfg, p.appDSN); err == nil {
		s.Close()
		t.Fatal("writer accepted by reader")
	}
	viewer, err := OpenPostgresReader(ctx, cfg, dsn)
	pgCheck(t, err)
	defer viewer.Close()
	list, err := viewer.Dashboard(ctx, "site")
	pgCheck(t, err)
	if len(list) == 0 || list[0].ID != r.ID || list[0].State != "issued" || list[0].Target != "bob" {
		t.Fatal("missing redacted dashboard entry")
	}
	for _, o := range list {
		if o.Subject != "" || o.Expected != "" || len(o.History) != 0 || o.Sender != "" {
			t.Fatalf("private content in dashboard %s", o.ID)
		}
	}
	if _, err = viewer.Do(ctx, "alice", Request{Action: "search", Project: "site"}); err == nil {
		t.Fatal("reader could load notes")
	}
}

func (p pgOfficeTest) authority(t *testing.T) {
	// This is the last subtest. Replace only the UUID in the test cluster to
	// simulate a different database served through the same connection string.
	s := p.open(t)
	pgCheck(t, s.Close())
	if local, err := Open(p.root, roster(t)); err == nil {
		local.Close()
		t.Fatal("SQLite opened in a pinned PostgreSQL directory")
	}
	p.exec(t, "UPDATE forge_office.metadata SET authority=gen_random_uuid()")
	if wrong, err := OpenPostgres(t.Context(), p.root, roster(t), p.appDSN); err == nil {
		wrong.Close()
		t.Fatal("existing workspace rebound to another authority")
	}
}

// A locked high-priority row must not block unrelated work. This uses a
// database lock held by another connection, not a simulated adapter delay.
func (p pgOfficeTest) skipLocked(t *testing.T) {
	s := p.open(t)
	high := issue("urgent", "research", "bob", "subject-a")
	high.Priority = 9
	low := issue("regular", "research", "bob", "subject-b")
	low.Priority = 8
	ok(t, s, "alice", high)
	ok(t, s, "alice", low)
	jobs := Plan{Project: "site", Supervisor: "supervisor", Bindings: []Binding{
		{"bob", "research", high.Subject, "test-research"},
		{"bob", "research", low.Subject, "test-research"},
	}}
	var calls []string
	adapters := map[string]Adapter{
		"test-research": func(_ context.Context, j Job) (Finding, error) {
			calls = append(calls, j.ID)
			return Finding{Text: "checked", Evidence: "found-" + j.ID}, nil
		},
	}
	tx, err := p.owner.Begin(t.Context())
	pgCheck(t, err)
	defer tx.Rollback(context.Background())
	var locked string
	pgCheck(t, tx.QueryRow(t.Context(), "SELECT id FROM forge_office.orders WHERE project='site' AND id=$1 FOR UPDATE", high.ID).Scan(&locked))
	dispatch := func(want string) {
		t.Helper()
		before := len(calls)
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		out, err := s.Dispatch(ctx, jobs.Supervisor, jobs, adapters)
		pgCheck(t, err)
		if len(calls) != before+1 || calls[before] != want || len(out.Submitted) != 1 || out.Submitted[0] != want || len(out.Unknown) > 0 {
			t.Fatalf("expected only %s, got %+v and calls %v", want, out, calls)
		}
	}
	dispatch(low.ID)
	var state string
	pgCheck(t, tx.QueryRow(t.Context(), "SELECT body->>'state' FROM forge_office.orders WHERE project='site' AND id=$1", locked).Scan(&state))
	if state != "issued" {
		t.Fatalf("locked order moved to %s", state)
	}
	pgCheck(t, tx.Rollback(t.Context()))
	dispatch(high.ID)
}
