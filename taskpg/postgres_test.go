package taskpg_test

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
	"forge.local/taskpg/pgtest"
	"github.com/jackc/pgx/v5"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func intent(id string) ts.Write { return ts.Write{ActorID: "owner", IdempotencyKey: id} }

func cluster(t *testing.T) string {
	t.Helper()
	dsn := pgtest.Cluster(t)
	must(t, taskpg.Migrate(t.Context(), dsn))
	db, err := taskpg.Open(t.Context(), dsn)
	must(t, err)
	defer db.Close()
	before, err := db.AuthorityID(t.Context())
	must(t, err)
	must(t, taskpg.Migrate(t.Context(), dsn))
	after, err := db.AuthorityID(t.Context())
	must(t, err)
	if before != after {
		t.Fatal("authority changed after migration")
	}
	return dsn
}

// Port of the SQLite conformance scenarios at 0e3791b.
func TestAuthorityJournalAndFences(t *testing.T) {
	path := cluster(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	db, e := taskpg.Open(ctx, path)
	must(t, e)
	defer db.Close()
	other, e := taskpg.Open(ctx, path)
	must(t, e)
	defer other.Close()
	a, e := db.AuthorityID(ctx)
	must(t, e)
	b, e := other.AuthorityID(ctx)
	must(t, e)
	if a == "" || a != b {
		t.Fatal(a, b)
	}
	_, e = db.RegisterProject(ctx, intent("init"), "p", "")
	must(t, e)
	initial, e := db.List(ctx, "p", ts.Page{})
	must(t, e)
	card, e := db.Create(ctx, intent("create"), "p", ts.Fields{Title: "test"})
	must(t, e)
	_, e = other.Enqueue(ctx, intent("bad"), card.Key, 2)
	if !errors.Is(e, ts.ErrConflict) {
		t.Fatal(e)
	}
	queued, e := db.Enqueue(ctx, intent("queue"), card.Key, 1)
	must(t, e)
	replay, e := other.Enqueue(ctx, intent("queue"), card.Key, 1)
	must(t, e)
	if replay.Revision != queued.Revision || replay.Generation != 1 {
		t.Fatal(replay)
	}
	_, e = db.Enqueue(ctx, intent("queue"), card.Key, 2)
	if !errors.Is(e, ts.ErrKeyReuse) {
		t.Fatal(e)
	}
	grants := make(chan ts.Grant, 2)
	for i, store := range []*taskpg.Store{db, other} {
		go func() {
			claim := ts.Claim{Key: card.Key, ExpectedRevision: 2, Generation: 1, WorkerID: "owner", AttemptID: fmt.Sprint("a", i)}
			g, e := store.Acquire(ctx, intent(claim.AttemptID), claim)
			if e != nil && !errors.Is(e, ts.ErrConflict) {
				t.Error(e)
			}
			grants <- g
		}()
	}
	g, loser := <-grants, <-grants
	if g.Fence == "" {
		g, loser = loser, g
	}
	if g.Fence == "" || loser.Fence != "" {
		t.Fatal("expected one winner")
	}
	r, e := other.ForWorker("stranger").Lookup(ctx, g.Key, 1, g.AttemptID)
	must(t, e)
	if r.Status != "active" || r.Grant != nil {
		t.Fatal("exposed grant")
	}
	renewed, e := db.Renew(ctx, intent("renew"), g)
	must(t, e)
	r, e = other.ForWorker("owner").Lookup(ctx, g.Key, 1, g.AttemptID)
	must(t, e)
	if r.Grant == nil || !r.Grant.ValidUntil.Equal(renewed.ValidUntil) {
		t.Fatal(r)
	}
	o := ts.Outcome{Status: "done", ReportID: "report"}
	for i, invalid := range []ts.Grant{g, renewed} {
		if i == 1 {
			invalid.Fence = "stale"
		}
		_, e = db.Finish(ctx, intent(fmt.Sprint("bad", i)), invalid, o)
		if !errors.Is(e, ts.ErrState) {
			t.Fatal(e)
		}
	}
	for range 2 {
		v, e := db.Finish(ctx, intent("finish"), renewed, o)
		must(t, e)
		if v.Revision != 4 {
			t.Fatal(v)
		}
	}
	r, e = other.Lookup(ctx, g.Key, 1, g.AttemptID)
	must(t, e)
	if r.Status != "finished" || r.Outcome == nil || *r.Outcome != o {
		t.Fatal(r)
	}
	must(t, other.Delete(ctx, intent("delete"), card.Key, 4))
	sub, e := other.Watch(ctx, "p", initial.Cursor)
	must(t, e)
	defer sub.Close()
	var cursor string
	for i := 1; i <= 5; i++ {
		v, e := sub.Next(ctx)
		must(t, e)
		if v.Revision != uint64(i) || v.Deleted != (i == 5) || v.Cursor == cursor {
			t.Fatal(v)
		}
		cursor = v.Cursor
	}
	end, e := db.List(ctx, "p", ts.Page{})
	must(t, e)
	if end.Cursor != cursor || len(end.Items) != 0 {
		t.Fatal(end)
	}
	if _, e = db.Watch(ctx, "x", cursor); !errors.Is(e, ts.ErrExpired) {
		t.Fatal(e)
	}
}
func TestDependenciesAndSnapshot(t *testing.T) {
	ctx := t.Context()
	db, e := taskpg.Open(ctx, cluster(t))
	must(t, e)
	defer db.Close()
	_, e = db.RegisterProject(ctx, intent("init"), "p", "")
	must(t, e)
	a, e := db.Create(ctx, intent("a"), "p", ts.Fields{Title: "A"})
	must(t, e)
	b, e := db.Create(ctx, intent("b"), "p", ts.Fields{Title: "B", DependsOn: []string{a.TaskID}})
	must(t, e)
	_, e = db.Replace(ctx, intent("cycle"), a.Key, 1, ts.Fields{Title: "cycle", DependsOn: []string{b.TaskID}})
	if !errors.Is(e, ts.ErrInvalidDependency) {
		t.Fatal(e)
	}
	if e = db.Delete(ctx, intent("delete"), a.Key, 1); !errors.Is(e, ts.ErrInvalidDependency) {
		t.Fatal(e)
	}
	p, e := db.List(ctx, "p", ts.Page{Limit: 1})
	must(t, e)
	next := ts.Page{PageToken: p.NextPageToken}
	n, e := db.List(ctx, "p", next)
	must(t, e)
	if p.Items[0].TaskID >= n.Items[0].TaskID || p.Cursor != n.Cursor {
		t.Fatal(p, n)
	}
	b, e = db.Enqueue(ctx, intent("qb"), b.Key, 1)
	must(t, e)
	if b.Status != "blocked" {
		t.Fatal(b)
	}
	if _, e = db.List(ctx, "p", next); !errors.Is(e, ts.ErrExpired) {
		t.Fatal(e)
	}
	reviewed := ts.Fields{Title: "A", Criteria: []string{"accepted scope"}}
	edited, e := db.Replace(ctx, intent("edit"), a.Key, a.Revision, reviewed)
	must(t, e)
	a = edited
	for i, status := range []string{"failed", "done"} {
		k := fmt.Sprint(i)
		a, e = db.Enqueue(ctx, intent("qa"+k), a.Key, a.Revision)
		must(t, e)
		g, e := db.Acquire(ctx, intent("grant"+k), ts.Claim{Key: a.Key, Generation: a.Generation, ExpectedRevision: a.Revision, AttemptID: "a" + k, WorkerID: "owner"})
		must(t, e)
		if _, e = db.Replace(ctx, intent("active"+k), a.Key, a.Revision+1, a.Fields); !errors.Is(e, ts.ErrState) {
			t.Fatal(e)
		}
		a, e = db.Finish(ctx, intent("end"+k), g, ts.Outcome{Status: status, ReportID: "r" + k})
		must(t, e)
		b, e = db.Get(ctx, b.Key)
		must(t, e)
		if b.Status != []string{"blocked", "queued"}[i] {
			t.Fatal(b)
		}
	}
	// A new dependency or criterion has not been verified by the finished attempt.
	c, e := db.Create(ctx, intent("c"), "p", ts.Fields{Title: "C"})
	must(t, e)
	before, e := db.List(ctx, "p", ts.Page{})
	must(t, e)
	_, e = db.Replace(ctx, intent("rewrite"), a.Key, a.Revision, ts.Fields{Title: "A", Criteria: []string{"new scope"}, DependsOn: []string{c.TaskID}})
	if !errors.Is(e, ts.ErrState) {
		t.Fatalf("replaced a completed prerequisite: %v", e)
	}
	replay, e := db.Replace(ctx, intent("edit"), a.Key, edited.Revision-1, reviewed)
	must(t, e)
	if !reflect.DeepEqual(replay, edited) {
		t.Fatal("lost original edit receipt", replay)
	}
	after, e := db.List(ctx, "p", ts.Page{})
	must(t, e)
	if !reflect.DeepEqual(after, before) {
		t.Fatal("completed task, dependent or journal changed", after)
	}
}

func TestRoleSeparation(t *testing.T) {
	ctx := t.Context()
	dsn := cluster(t)
	admin, err := pgx.Connect(ctx, dsn)
	must(t, err)
	defer admin.Close(ctx)
	var protected int
	must(t, admin.QueryRow(ctx, `SELECT count(*) FROM pg_class WHERE relnamespace='forge_tasks'::regnamespace AND relkind='r' AND relrowsecurity AND NOT relforcerowsecurity`).Scan(&protected))
	if protected != 6 {
		t.Fatalf("RLS protected %d tables", protected)
	}
	_, err = admin.Exec(ctx, `
 CREATE ROLE panel LOGIN;
 CREATE ROLE machine LOGIN;
 CREATE ROLE second LOGIN;
 CREATE ROLE anon LOGIN;
 CREATE ROLE authenticated LOGIN;
 GRANT USAGE ON SCHEMA forge_tasks TO panel,machine,second;
 GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),forge_tasks.write(text,text,text,jsonb) TO panel,machine,second;
 INSERT INTO forge_tasks.bindings VALUES('panel','site',NULL),('machine','site','w1'),('second','site','w2');
 `)
	must(t, err)
	must(t, taskpg.Migrate(ctx, dsn))
	owner, err := taskpg.Open(ctx, dsn)
	must(t, err)
	defer owner.Close()
	_, err = owner.RegisterProject(ctx, intent("hidden"), "other", "")
	must(t, err)
	for _, login := range []string{"anon", "authenticated"} {
		if st, err := taskpg.Open(ctx, dsn+" user="+login); err == nil {
			st.Close()
			t.Fatal("public access", login)
		}
	}
	direct, err := pgx.Connect(ctx, dsn+" user=machine")
	must(t, err)
	defer direct.Close(ctx)
	if _, err = direct.Exec(ctx, "SELECT * FROM forge_tasks.attempts"); err == nil {
		t.Fatal("private table exposed")
	}
	panel, err := taskpg.Open(ctx, dsn+" user=panel")
	must(t, err)
	defer panel.Close()
	exec1, err := taskpg.Open(ctx, dsn+" user=machine")
	must(t, err)
	defer exec1.Close()
	exec2, err := taskpg.Open(ctx, dsn+" user=second")
	must(t, err)
	defer exec2.Close()
	_, err = panel.RegisterProject(ctx, intent("register"), "site", "")
	must(t, err)
	for _, s := range []*taskpg.Store{panel, exec1, exec2} {
		p, e := s.Projects(ctx, ts.Page{})
		must(t, e)
		if len(p.Items) != 1 || p.Items[0].ProjectID != "site" {
			t.Fatal(p)
		}
		if _, e = s.List(ctx, "other", ts.Page{}); !errors.Is(e, ts.ErrNotFound) {
			t.Fatal(e)
		}
	}
	fields := ts.Fields{Title: "job"}
	if _, err = exec1.Create(ctx, intent("mutate"), "site", fields); !errors.Is(err, ts.ErrState) {
		t.Fatal("worker editor", err)
	}
	v, err := panel.Create(ctx, intent("create"), "site", fields)
	must(t, err)
	v, err = panel.Enqueue(ctx, intent("queue"), v.Key, 1)
	must(t, err)
	c := ts.Claim{Key: v.Key, WorkerID: "w1", AttemptID: "a", ExpectedRevision: 2, Generation: 1}
	w := ts.Write{ActorID: "w1", IdempotencyKey: "acquire"}
	for _, s := range []*taskpg.Store{panel, exec2} {
		if _, err = s.ForWorker("w1").Acquire(ctx, w, c); !errors.Is(err, ts.ErrState) {
			t.Fatal("spoofed login", err)
		}
	}
	g, err := exec1.ForWorker("w1").Acquire(ctx, w, c)
	must(t, err)
	for _, s := range []*taskpg.Store{panel, exec2} {
		res, e := s.ForWorker("w1").Lookup(ctx, v.Key, 1, "a")
		must(t, e)
		if res.Grant != nil {
			t.Fatal("foreign grant")
		}
		if _, e = s.ForWorker("w1").Acquire(ctx, w, c); !errors.Is(e, ts.ErrState) {
			t.Fatal("receipt leak", e)
		}
	}
	res, err := exec1.ForWorker("w1").Lookup(ctx, v.Key, 1, "a")
	must(t, err)
	if res.Grant == nil || res.Grant.Fence != g.Fence {
		t.Fatal("missing owner grant")
	}
	_, err = admin.Exec(ctx, "UPDATE forge_tasks.attempts SET admission=admission||jsonb_build_object('ValidUntil',clock_timestamp()-interval '1 minute')")
	must(t, err)
	res, err = exec1.ForWorker("w1").Lookup(ctx, v.Key, 1, "a")
	must(t, err)
	if res.Status != "unknown" || res.Grant != nil {
		t.Fatal(res)
	}
	// Use the exact expired grant, not merely a stale client timestamp.
	must(t, admin.QueryRow(ctx, "SELECT (admission->>'ValidUntil')::timestamptz FROM forge_tasks.attempts WHERE id='a'").Scan(&g.ValidUntil))
	w.IdempotencyKey = "renew-late"
	if _, err = exec1.Renew(ctx, w, g); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}
	w.IdempotencyKey = "late"
	if _, err = exec1.Finish(ctx, w, g, ts.Outcome{Status: "done", ReportID: "report"}); !errors.Is(err, ts.ErrState) {
		t.Fatal(err)
	}

	_, err = admin.Exec(ctx, "UPDATE forge_tasks.dataset SET authority=gen_random_uuid()")
	must(t, err)
	if _, err = panel.Create(ctx, intent("wrong-source"), "site", fields); !errors.Is(err, ts.ErrUnavailable) {
		t.Fatal("unfenced source", err)
	}
}
