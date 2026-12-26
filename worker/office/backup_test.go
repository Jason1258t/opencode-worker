package office

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOfficeSnapshot(t *testing.T) {
	ctx := t.Context()
	cfg := roster(t)
	root := t.TempDir()
	src, archive, dst := filepath.Join(root, "office"), filepath.Join(root, "snapshot"), filepath.Join(root, "restore")
	s := fixture(t, src, cfg)
	if _, err := s.db.Exec("pragma journal_mode=WAL"); err != nil {
		t.Fatal(err)
	}

	for _, id := range []string{"queued", "active", "uncertain"} {
		req := issue(id, "research", "bob", "browser")
		ok(t, s, "alice", req)
		if id != "queued" {
			ok(t, s, "bob", edit(id, "start"))
		}
		if id == "uncertain" {
			r := edit(id, "unknown")
			r.Evidence = "previous"
			ok(t, s, "bob", r)
		}
	}
	ok(t, s, "alice", Request{Action: "remember", Scope: "personal", Key: "remember", ID: "one", Text: "private", Evidence: "local"})
	r, e := Backup(ctx, src, archive)
	if e != nil || r.Orders != 3 || r.Intents != 7 || r.Notes != 1 {
		t.Fatal(r, e)
	}
	if _, e = Open(archive, cfg); e == nil {
		t.Fatal("snapshot opened as active office")
	}
	if _, e = Backup(ctx, src, archive); e == nil {
		t.Fatal("overwrite")
	}
	if _, e = Restore(ctx, archive, dst, r.SHA256, ""); e == nil {
		t.Fatal("unreviewed")
	}
	if _, e = Restore(ctx, archive, filepath.Join(root, "bad"), strings.Repeat("0", 64), "receipt"); e == nil {
		t.Fatal("bad digest")
	}
	verified, e := VerifyBackup(ctx, archive)
	if e != nil || verified.SHA256 != r.SHA256 {
		t.Fatal(e)
	}
	restored, e := Restore(ctx, archive, dst, r.SHA256, "receipt")
	if e != nil || len(restored.Pending) != 3 {
		t.Fatal(restored, e)
	}
	if _, e = Restore(ctx, archive, dst, r.SHA256, "receipt"); e == nil {
		t.Fatal("overwrite active office")
	}
	recovered := fixture(t, dst, cfg)
	for _, item := range restored.Pending {
		if item.State != "unknown" {
			t.Fatal(item)
		}
		o := ok(t, recovered, "bob", Request{Action: "show", ID: item.ID}).Order
		if item.ID == "uncertain" && o.History[2].Evidence != "previous" {
			t.Fatal("receipt lost")
		}
		if item.ID == "queued" {
			fails(t, recovered, "bob", edit(item.ID, "start"), ErrConflict)
		}
	}
	if len(ok(t, recovered, "alice", Request{Action: "search", Query: "private"}).Notes) != 1 {
		t.Fatal("memory lost")
	}
	if len(ok(t, recovered, "bob", Request{Action: "search", Query: "private"}).Notes) != 0 {
		t.Fatal("memory exposed")
	}
	link := filepath.Join(root, "link")
	if e = os.Symlink(archive, link); e != nil {
		t.Fatal(e)
	}
	if _, e = VerifyBackup(ctx, link); e == nil {
		t.Fatal("symlink accepted")
	}
	file := filepath.Join(archive, snapshot)
	if e = os.Chmod(file, 0644); e != nil {
		t.Fatal(e)
	}
	if _, e = VerifyBackup(ctx, archive); e == nil {
		t.Fatal("public backup")
	}
	if e = os.Chmod(file, 0600); e != nil {
		t.Fatal(e)
	}
	if e = os.Truncate(file, 500); e != nil {
		t.Fatal(e)
	}
	if _, e = VerifyBackup(ctx, archive); e == nil {
		t.Fatal("corrupt backup")
	}
}

func TestBackupAndRestoreDispatchedOrder(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	src, archive, dst := filepath.Join(root, "live"), filepath.Join(root, "saved"), filepath.Join(root, "after")
	cfg := roster(t)
	s := fixture(t, src, cfg)
	p := plan()
	p.Audits = nil
	ok(t, s, "supervisor", issue("sweep", "cleanup", "janitor", "cache"))
	bindings, e := s.validatePlan("supervisor", p, s.LocalAdapters())
	if e != nil {
		t.Fatal(e)
	}
	j, fn, e := s.reserve(ctx, p, bindings)
	if e != nil || fn == nil {
		t.Fatal(e)
	}
	if e = s.recordReceipt(ctx, p, j, Finding{Text: "Applied", Evidence: "check-1"}); e != nil {
		t.Fatal(e)
	}
	snapshot, e := Backup(ctx, src, archive)
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	if _, e = Restore(ctx, archive, dst, snapshot.SHA256, "supervisor-check"); e != nil {
		t.Fatal(e)
	}
	recovered := fixture(t, dst, cfg)
	result := pass(t, recovered, p)
	if len(result.Recovered) != 1 || result.Recovered[0] != "sweep" {
		t.Fatal(result)
	}
	if next := pass(t, recovered, p); len(next.Submitted) != 0 {
		t.Fatal("duplicate dispatch")
	}
}
