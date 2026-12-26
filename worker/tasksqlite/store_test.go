package tasksqlite_test

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/tasksqlite"
)

func must(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}
func intent(id string) ts.Write { return ts.Write{ActorID: "owner", IdempotencyKey: id} }
func TestAuthorityJournalAndFences(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	path := filepath.Join(t.TempDir(), "tasks.db")
	db, e := tasksqlite.Open(path)
	must(t, e)
	defer db.Close()
	other, e := tasksqlite.Open(path)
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
	for i, store := range []*tasksqlite.Store{db, other} {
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
	db, e := tasksqlite.Open(":memory:")
	must(t, e)
	defer db.Close()
	_, e = db.RegisterProject(ctx, intent("init"), "p", "")
	must(t, e)
	a, e := db.Create(ctx, intent("a"), "p", ts.Fields{Title: "A"})
	must(t, e)
	b, e := db.Create(ctx, intent("b"), "p", ts.Fields{Title: "B", DependsOn: []string{a.TaskID}})
	must(t, e)
	_, e = db.Replace(ctx, intent("cycle"), a.Key, 1, ts.Fields{Title: "cycle", DependsOn: []string{b.TaskID}})
	if !errors.Is(e, tasksqlite.ErrDependency) {
		t.Fatal(e)
	}
	if e = db.Delete(ctx, intent("delete"), a.Key, 1); !errors.Is(e, tasksqlite.ErrDependency) {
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

func TestQueueRevocationKeepsPriorReceipt(t *testing.T) {
	ctx := t.Context()
	s, e := tasksqlite.Open(filepath.Join(t.TempDir(), "t.db"))
	must(t, e)
	defer s.Close()
	_, e = s.RegisterProject(ctx, intent("init"), "p", "")
	must(t, e)
	a, e := s.Create(ctx, intent("first"), "p", ts.Fields{Title: "first"})
	must(t, e)
	b, e := s.Create(ctx, intent("second"), "p", ts.Fields{Title: "second"})
	must(t, e)
	prior, e := s.Enqueue(ctx, intent("q"), a.Key, 1)
	must(t, e)
	editor := s.WithQueueCheck(func(project string) error {
		if project != "p" {
			t.Fatal(project)
		}
		return ts.ErrUnavailable
	})
	replay, e := editor.Enqueue(ctx, intent("q"), a.Key, 1)
	must(t, e)
	if replay.Revision != prior.Revision {
		t.Fatal(replay)
	}
	if _, e = editor.Enqueue(ctx, intent("next"), b.Key, 1); !errors.Is(e, ts.ErrUnavailable) {
		t.Fatal(e)
	}
	after, e := s.Get(ctx, b.Key)
	must(t, e)
	if after.Generation != 0 || after.Status != "pending" {
		t.Fatal(after)
	}
}
