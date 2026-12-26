package delivery

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"
)

func (f *fixture) gate(t *testing.T) *Gate {
	t.Helper()
	f.review.ID = f.review.AttemptID
	f.order.AcceptanceID = f.review.ID
	g, err := NewGate(f.StateDir, f.profile)
	must(t, err)
	return g
}

func (f fixture) checkGate(t *testing.T, g *Gate, expected Record) {
	t.Helper()
	got, err := g.Check(t.Context(), f.profile.ProjectID, f.review.TaskID, f.review.AttemptID, f.review.SHA256)
	must(t, err)
	if !equal(got, expected.Receipts) {
		t.Fatalf("got %+v, want %+v", got, expected.Receipts)
	}
}

func (f fixture) journal() string {
	return filepath.Join(f.StateDir, sum([]byte(f.profile.ProjectID))+".json")
}

func TestGateIdentityAndLocalScope(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	g := f.gate(t)
	if g.Identity() == "" || g.Identity() != f.gate(t).Identity() {
		t.Fatal("unstable identity")
	}
	other, err := NewGate(t.TempDir(), f.profile)
	must(t, err)
	if other.Identity() == g.Identity() {
		t.Fatal("journal directory not bound")
	}
	f.profile.Publisher = "other"
	if g.Identity() == f.gate(t).Identity() {
		t.Fatal("profile not bound")
	}
	if _, err := NewGate("relative", f.profile); err == nil {
		t.Fatal("accepted relative journal")
	}
	for _, step := range []Step{
		{"release", "https://example.invalid", "v1"},
		{"terminal", t.TempDir(), ""},
		{"merge", t.TempDir(), ""},
		{"branch", "relative", "main"},
	} {
		f.profile.Steps[0] = step
		if _, err := NewGate(f.StateDir, f.profile); err == nil {
			t.Fatal("accepted unsupported step", step)
		}
	}
}

func TestGateLostReplyAndReadOnlyRestart(t *testing.T) {
	repo, dest := remote(t), t.TempDir()
	f := setup(t, Step{"branch", repo, "result"}, Step{"release", repo, "v1"}, Step{"deploy", dest, ""})
	g := f.gate(t)
	f.checkGate(t, g, Record{})
	if _, err := os.Stat(f.StateDir); !os.IsNotExist(err) {
		t.Fatalf("reader created journal: %v", err)
	}
	f.accept(t)
	f.checkGate(t, g, Record{})
	a := &lost{Adapter: LocalGit{}}
	f.Adapters["branch"] = a
	unknown, err := f.deliver()
	want(t, err, ErrUnknown)
	restarted := f.gate(t)
	f.checkGate(t, restarted, Record{})
	if git(t, repo, "show", "result:package.bin") != payload || git(t, repo, "tag", "--list") != "" {
		t.Fatal("unexpected publication")
	}
	saved, err := f.Status("site", f.review.ID)
	must(t, err)
	if !equal(saved, unknown) {
		t.Fatal("reader reconciled the lost reply")
	}
	s := Service{StateDir: f.StateDir, Adapters: LocalAdapters()}
	partial, err := s.Reconcile(t.Context(), f.profile, f.order, "ops")
	must(t, err)
	if partial.Receipts[0].Status != "confirmed" || partial.Receipts[1].Status != "pending" {
		t.Fatal(partial)
	}
	f.checkGate(t, restarted, Record{})
	if git(t, repo, "tag", "--list") != "" {
		t.Fatal("reader executed pending release")
	}
	a.hide = false
	done, err := f.deliver()
	must(t, err)
	must(t, os.Remove(f.path))
	before, err := os.Stat(f.journal())
	must(t, err)
	for range 2 {
		f.checkGate(t, restarted, done)
	}
	after, err := os.Stat(f.journal())
	must(t, err)
	if a.calls != 1 || !os.SameFile(before, after) {
		t.Fatal("repeated action or journal rewrite")
	}
	git(t, repo, "update-ref", "-d", "refs/tags/v1")
	got, err := g.Check(t.Context(), "site", "task", f.review.ID, f.order.SHA256)
	want(t, err, ErrConflict)
	if got != nil || git(t, repo, "tag", "--list") != "" {
		t.Fatal("reader returned partial receipts or repaired the release")
	}
}

func TestGateMergePinsPolicyAndRechecksHead(t *testing.T) {
	f, repo, foreign := projectFixture(t)
	g := f.gate(t)
	a := &lost{Adapter: ProjectGit{}}
	f.Adapters["merge"] = a
	f.accept(t)
	_, err := f.deliver()
	want(t, err, ErrUnknown)
	must(t, os.Remove(f.path))
	f.checkGate(t, g, Record{})
	s := Service{StateDir: f.StateDir, Adapters: LocalAdapters()}
	done, err := s.Reconcile(t.Context(), f.profile, f.order, "ops")
	must(t, err)
	f.checkGate(t, f.gate(t), done)
	if a.calls != 1 || git(t, repo, "rev-list", "--count", "main") != "2\n" {
		t.Fatal("merge repeated")
	}
	f.profile.Steps[0].Ref = "other"
	f.profile.Patch.Files["answer.txt"] = "deleted"
	f.profile.Patch.BaseCommit = foreign
	f.checkGate(t, g, done)
	git(t, repo, "update-ref", "refs/heads/main", foreign, done.Decision.Proof.Commit)
	got, err := g.Check(t.Context(), "site", "task", f.review.ID, f.order.SHA256)
	want(t, err, ErrConflict)
	if got != nil || git(t, repo, "rev-parse", "main") != foreign+"\n" {
		t.Fatal("reader accepted or replaced a moved head")
	}
}

func TestGateRejectsSubstitution(t *testing.T) {
	dest := t.TempDir()
	f := setup(t, Step{"deploy", dest, ""}, Step{"branch", remote(t), "result"})
	g := f.gate(t)
	f.accept(t)
	_, err := f.deliver()
	must(t, err)
	original, err := os.ReadFile(f.journal())
	must(t, err)
	for name, mutate := range map[string]func(*Record){
		"review ID":        func(r *Record) { r.Decision.Order.ID = "other" },
		"review project":   func(r *Record) { r.Decision.Order.ProjectID = "elsewhere" },
		"task":             func(r *Record) { r.Decision.Order.TaskID = "another" },
		"attempt":          func(r *Record) { r.Decision.Order.AttemptID = "" },
		"review digest":    func(r *Record) { r.Decision.Order.SHA256 = sum(nil) },
		"reviewer":         func(r *Record) { r.Decision.Order.Owner = "ops" },
		"review expiry":    func(r *Record) { r.Decision.Order.ExpiresAt = r.Decision.At },
		"rejected":         func(r *Record) { r.Decision.Accepted = false },
		"check":            func(r *Record) { r.Decision.Check = "git-patch-v1" },
		"proof":            func(r *Record) { r.Decision.Proof = &PatchProof{} },
		"profile":          func(r *Record) { r.Decision.ProfileSHA256 = sum(nil) },
		"target":           func(r *Record) { r.Steps[0].Target = t.TempDir() },
		"missing order":    func(r *Record) { r.Delivery = nil },
		"acceptance":       func(r *Record) { r.Delivery.AcceptanceID = "other" },
		"delivery ID":      func(r *Record) { r.Delivery.ID = "other" },
		"delivery project": func(r *Record) { r.Delivery.ProjectID = "elsewhere" },
		"delivery digest":  func(r *Record) { r.Delivery.SHA256 = sum(nil) },
		"publisher":        func(r *Record) { r.Delivery.Owner = "qa" },
		"actions":          func(r *Record) { slices.Reverse(r.Delivery.Actions) },
		"receipt order":    func(r *Record) { slices.Reverse(r.Receipts) },
		"receipt count":    func(r *Record) { r.Receipts = r.Receipts[:1] },
		"operation":        func(r *Record) { r.Receipts[1].OperationID = r.Receipts[0].OperationID },
		"failed":           func(r *Record) { r.Receipts[1].Status = "failed"; r.Receipts[1].Evidence = "" },
		"gap":              func(r *Record) { r.Receipts[0].Status = "pending"; r.Receipts[0].Evidence = "" },
		"evidence":         func(r *Record) { r.Receipts[0].Evidence = "forged" },
		"empty evidence":   func(r *Record) { r.Receipts[0].Evidence = "" },
	} {
		t.Run(name, func(t *testing.T) {
			var records map[string]*Record
			must(t, json.Unmarshal(original, &records))
			mutate(records[f.review.ID])
			data, err := json.Marshal(records)
			must(t, err)
			must(t, os.WriteFile(f.journal(), data, 0600))
			if got, err := g.Check(t.Context(), "site", "task", f.review.ID, f.order.SHA256); err == nil || got != nil {
				t.Fatalf("accepted modified record: %+v, %v", got, err)
			}
		})
	}
	must(t, os.WriteFile(f.journal(), original, 0600))
	must(t, os.WriteFile(filepath.Join(dest, "package.bin"), []byte("foreign"), 0600))
	_, err = g.Check(t.Context(), "site", "task", f.review.ID, f.order.SHA256)
	want(t, err, ErrConflict)
}

func TestGateJournalAndLookup(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	g := f.gate(t)
	f.accept(t)
	done, err := f.deliver()
	must(t, err)
	got, err := g.Check(t.Context(), "site", "task", "absent", f.order.SHA256)
	must(t, err)
	if got != nil {
		t.Fatal("matched another attempt")
	}
	for _, query := range [][4]string{
		{"other", "task", f.review.ID, f.order.SHA256},
		{"site", "other", f.review.ID, f.order.SHA256},
		{"site", "task", f.review.ID, sum(nil)},
		{"site", "task", f.order.ID, f.order.SHA256},
	} {
		if got, err := g.Check(t.Context(), query[0], query[1], query[2], query[3]); err == nil || got != nil {
			t.Fatal("accepted conflicting lookup", query)
		}
	}
	// Both authorizations were valid at review, but have since expired.
	done.Decision.At = time.Now().UTC().Add(-2 * time.Hour)
	done.Decision.Order.ExpiresAt = done.Decision.At.Add(time.Hour)
	done.Delivery.ExpiresAt = done.Decision.Order.ExpiresAt
	data, err := json.Marshal(map[string]Record{f.review.ID: done})
	must(t, err)
	must(t, os.WriteFile(f.journal(), data, 0600))
	f.checkGate(t, g, done)
	for _, bad := range []string{
		"null", string(data[:len(data)-1]), string(data) + "{}",
		string(data[:len(data)-1]) + "," + string(data[1:]),
	} {
		must(t, os.WriteFile(f.journal(), []byte(bad), 0600))
		_, err := g.Check(t.Context(), "site", "task", f.review.ID, f.order.SHA256)
		want(t, err, ErrConflict)
	}
	must(t, os.Remove(f.journal()))
	must(t, os.WriteFile(f.path, data, 0600))
	must(t, os.Symlink(f.path, f.journal()))
	if _, err := g.Check(t.Context(), "site", "task", f.review.ID, f.order.SHA256); err == nil {
		t.Fatal("followed journal symlink")
	}
}

func TestGateDeadlineAndWriterLock(t *testing.T) {
	f := setup(t, Step{"deploy", t.TempDir(), ""})
	g := f.gate(t)
	f.accept(t)
	done, err := f.deliver()
	must(t, err)
	lock, err := os.Open(filepath.Join(f.StateDir, sum([]byte("site"))+".lock"))
	must(t, err)
	defer lock.Close()
	must(t, syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB))
	ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancel()
	got, err := g.Check(ctx, "site", "task", f.review.ID, f.order.SHA256)
	want(t, err, context.DeadlineExceeded)
	if got != nil {
		t.Fatal(got)
	}
	// Release the lock even on a regression to a blocking flock.
	timer := time.AfterFunc(2*time.Second, func() { lock.Close() })
	defer timer.Stop()
	f.checkGate(t, g, done)
	if !timer.Stop() {
		t.Fatal("reader blocked by writer")
	}
}
