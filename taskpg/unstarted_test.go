package taskpg_test

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
	"github.com/jackc/pgx/v5"
)

func TestFailUnstartedReplyLostAndRevocation(t *testing.T) {
	checkExpiredRecovery(t, false)
}

func TestFailInterruptedReplyLostAndRevocation(t *testing.T) {
	checkExpiredRecovery(t, true)
}

func checkExpiredRecovery(t *testing.T, interrupted bool) {
	t.Helper()
	dsn := cluster(t)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	admin, err := pgx.Connect(ctx, dsn)
	must(t, err)
	defer admin.Close(ctx)
	_, err = admin.Exec(ctx, `
 CREATE ROLE panel LOGIN;
 CREATE ROLE machine LOGIN;
 CREATE ROLE second LOGIN;
 CREATE ROLE replacement LOGIN;
 GRANT USAGE ON SCHEMA forge_tasks TO panel,machine,second,replacement;
 GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),forge_tasks.write(text,text,text,jsonb) TO panel,machine,second,replacement;
 INSERT INTO forge_tasks.bindings VALUES('panel','site',NULL),('machine','site','w1'),('second','site','w2'),('replacement','site','w1');
 `)
	must(t, err)
	open := func(path string) *taskpg.Store {
		t.Helper()
		db, err := taskpg.Open(ctx, path)
		must(t, err)
		t.Cleanup(func() { db.Close() })
		return db
	}
	panel := open(dsn + " user=panel")
	_, err = panel.RegisterProject(ctx, intent("project"), "site", "")
	must(t, err)
	card, err := panel.Create(ctx, intent("card"), "site", ts.Fields{Title: "parent"})
	must(t, err)
	child, err := panel.Create(ctx, intent("child"), "site", ts.Fields{Title: "child", DependsOn: []string{card.TaskID}})
	must(t, err)
	child, err = panel.Enqueue(ctx, intent("block"), child.Key, child.Revision)
	must(t, err)
	card, err = panel.Enqueue(ctx, intent("queue"), card.Key, card.Revision)
	must(t, err)
	claim := ts.Claim{Key: card.Key, WorkerID: "w1", AttemptID: "a1", Generation: card.Generation, ExpectedRevision: card.Revision}
	workerDSN := dsn + " user=machine"
	raw := open(workerDSN)
	owner := raw.ForWorker("w1")
	write := func(key string) ts.Write { return ts.Write{ActorID: "w1", IdempotencyKey: key} }
	grant, err := owner.Acquire(ctx, write("start"), claim)
	must(t, err)
	before, err := panel.List(ctx, "site", ts.Page{})
	must(t, err)
	recoverExpired := func(db *taskpg.Store, w ts.Write, c ts.Claim) (ts.Task, error) {
		if interrupted {
			return db.FailInterrupted(ctx, w, c, grant.Fence)
		}
		return db.FailUnstarted(ctx, w, c)
	}
	fail := write("unstarted-a1")
	if interrupted {
		fail = write("crash-a1")
		if _, err := owner.InterruptedOutcome(ctx, claim, grant.Fence); !errors.Is(err, ts.ErrState) {
			t.Fatal("live grant eligible", err)
		}
	}
	if _, err = recoverExpired(owner, fail, claim); !errors.Is(err, ts.ErrState) {
		t.Fatal("active grant", err)
	}
	// Simulate expiry on this private cluster only. Reapplying the migration
	// must keep the original login's Acquire receipt and the matching fence.
	_, err = admin.Exec(ctx, `UPDATE forge_tasks.attempts SET admission=admission||jsonb_build_object('ValidUntil',clock_timestamp()-interval '1 minute') WHERE id='a1'`)
	must(t, err)
	must(t, taskpg.Migrate(ctx, dsn))
	for _, db := range []*taskpg.Store{
		raw, raw.ForWorker("w2"), panel.ForWorker("w1"),
		open(dsn + " user=second").ForWorker("w1"),
		open(dsn + " user=replacement").ForWorker("w1"),
	} {
		if interrupted {
			if _, err := db.InterruptedOutcome(ctx, claim, grant.Fence); !errors.Is(err, ts.ErrState) {
				t.Fatal("unauthorized inspection", err)
			}
		}
		if _, err = recoverExpired(db, fail, claim); !errors.Is(err, ts.ErrState) {
			t.Fatal("unauthorized recovery", err)
		}
	}
	if interrupted {
		if _, err := owner.InterruptedOutcome(ctx, claim, "wrong"); !errors.Is(err, ts.ErrState) {
			t.Fatal("wrong fence", err)
		}
		if _, err := owner.FailInterrupted(ctx, fail, claim, "wrong"); !errors.Is(err, ts.ErrState) {
			t.Fatal("wrong fence", err)
		}
		if o, err := owner.InterruptedOutcome(ctx, claim, grant.Fence); err != nil || o != nil {
			t.Fatal("missing expired grant", o, err)
		}
	}
	foreign := fail
	foreign.ActorID = "w2"
	if _, err = recoverExpired(owner, foreign, claim); !errors.Is(err, ts.ErrState) {
		t.Fatal("foreign actor", err)
	}
	stale := claim
	stale.Generation++
	wrong := claim
	wrong.ExpectedRevision++
	for _, c := range []ts.Claim{stale, wrong} {
		if _, err = recoverExpired(owner, fail, c); !errors.Is(err, ts.ErrState) {
			t.Fatal("stale claim", err)
		}
	}
	still, err := panel.List(ctx, "site", ts.Page{})
	must(t, err)
	if !reflect.DeepEqual(still, before) {
		t.Fatal("refusal changed project")
	}
	proxy, armed := loseReply(t, workerDSN)
	lost := open(proxy).ForWorker("w1")
	armed.Store(true)
	_, err = recoverExpired(lost, fail, claim)
	if !errors.Is(err, ts.ErrUnknown) || armed.Load() {
		t.Fatal("expected lost reply after commit", err)
	}
	reopened := open(workerDSN).ForWorker("w1")
	r, err := reopened.Lookup(ctx, card.Key, card.Generation, claim.AttemptID)
	must(t, err)
	want := ts.Outcome{Status: "failed", ReportID: "ra1"}
	if interrupted {
		want.ReportID = fail.IdempotencyKey
		o, err := reopened.InterruptedOutcome(ctx, claim, grant.Fence)
		if err != nil || o == nil || *o != want {
			t.Fatal("lost reply", o, err)
		}
	}
	if r.Status != "finished" || r.Outcome == nil || *r.Outcome != want || r.Grant != nil {
		t.Fatal(r)
	}
	replay, err := recoverExpired(reopened, fail, claim)
	must(t, err)
	if replay.Status != "failed" || replay.Revision != card.Revision+2 || replay.Generation != card.Generation {
		t.Fatal(replay)
	}
	if _, err = recoverExpired(reopened, fail, stale); !errors.Is(err, ts.ErrKeyReuse) {
		t.Fatal("different request", err)
	}
	sub, err := panel.Watch(ctx, "site", before.Cursor)
	must(t, err)
	defer sub.Close()
	change, err := sub.Next(ctx)
	must(t, err)
	after, err := panel.List(ctx, "site", ts.Page{})
	must(t, err)
	if change.Cursor != after.Cursor || change.Key != card.Key || change.Revision != replay.Revision {
		t.Fatal("missing or duplicate event", change)
	}
	blocked, err := panel.Get(ctx, child.Key)
	must(t, err)
	if blocked.Status != "blocked" || !reflect.DeepEqual(blocked, child) {
		t.Fatal(blocked)
	}
	next, err := panel.Enqueue(ctx, intent("retry"), card.Key, replay.Revision)
	must(t, err)
	nextClaim := ts.Claim{Key: next.Key, Generation: next.Generation, ExpectedRevision: next.Revision, AttemptID: "a2", WorkerID: "w1"}
	_, err = owner.Acquire(ctx, write("start2"), nextClaim)
	must(t, err)
	if _, err = recoverExpired(owner, write("late"), claim); !errors.Is(err, ts.ErrState) {
		t.Fatal("old attempt", err)
	}
	old, err := recoverExpired(owner, fail, claim)
	must(t, err)
	if !reflect.DeepEqual(old, replay) {
		t.Fatal("incorrect prior receipt", old)
	}
	current, err := panel.Get(ctx, next.Key)
	must(t, err)
	if current.Status != "running" || current.Generation != claim.Generation+1 || current.Revision != next.Revision+1 {
		t.Fatal(current)
	}
	_, err = admin.Exec(ctx, "DELETE FROM forge_tasks.bindings WHERE login='machine' AND project='site'")
	must(t, err)
	if _, err = recoverExpired(owner, fail, claim); !errors.Is(err, ts.ErrNotFound) {
		t.Fatal("revoked receipt", err)
	}
}
