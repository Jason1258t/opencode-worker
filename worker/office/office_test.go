package office

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func roster(t *testing.T) Config {
	t.Helper()
	var cfg Config
	b, e := os.ReadFile("example.json")
	if e != nil {
		t.Fatal(e)
	}
	if e = json.Unmarshal(b, &cfg); e != nil {
		t.Fatal(e)
	}
	cfg.Projects["other"] = map[string]Member{"alice": cfg.Projects["site"]["alice"]}
	return cfg
}
func fixture(t *testing.T, dir string, cfg Config) *Store {
	t.Helper()
	s, err := Open(dir, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}
func ok(t *testing.T, s *Store, a string, r Request) Result {
	t.Helper()
	if r.Project == "" {
		r.Project = "site"
	}
	res, err := s.Do(context.Background(), a, r)
	if err != nil {
		t.Fatalf("%s %s %s: %v", a, r.Action, r.ID, err)
	}
	return res
}
func fails(t *testing.T, s *Store, a string, r Request, want error) {
	t.Helper()
	if r.Project == "" {
		r.Project = "site"
	}
	if _, err := s.Do(context.Background(), a, r); !errors.Is(err, want) {
		t.Fatalf("%s %s %s: got %v want %v", a, r.Action, r.ID, err, want)
	}
}
func edit(id, action string) Request { return Request{ID: id, Action: action, Key: id + "-" + action} }
func issue(id, kind, target, subject string) Request {
	r := edit(id, "issue")
	r.Kind = kind
	r.Target = target
	r.Subject = subject
	r.Deadline = time.Now().UTC().Add(time.Hour)
	r.Expected = "record a receipt"
	return r
}

func TestOrdersAndReconciliation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	cfg := roster(t)
	s := fixture(t, dir, cfg)
	pkg := strings.Repeat("a", 64)
	a := issue("verify", "acceptance", "qa", pkg)
	a.Attempt = "attempt-42"
	fails(t, s, "alice", a, ErrDenied)
	ok(t, s, "coder", a)
	fails(t, s, "bob", Request{Action: "show", ID: a.ID}, ErrDenied)
	if list := ok(t, s, "qa", Request{Action: "inbox"}).Inbox; len(list) != 1 || list[0].ID != a.ID {
		t.Fatal(list)
	}
	fails(t, s, "coder", edit(a.ID, "start"), ErrDenied)
	d := issue("ship", "delivery", "release", pkg)
	d.Destination = "staging"
	d.Attempt = a.Attempt
	d.Parent = a.ID
	fails(t, s, "qa", d, ErrDenied)
	ok(t, s, "qa", edit(a.ID, "start"))
	send := edit(a.ID, "submit")
	send.Text = "green"
	send.Evidence = "test-01"
	fails(t, s, "qa", send, ErrInvalid)
	send.Verdict = "pass"
	ok(t, s, "qa", send)
	fails(t, s, "qa", edit(a.ID, "approve"), ErrDenied)
	ok(t, s, "coder", edit(a.ID, "approve"))
	wrong := d
	wrong.Subject = strings.Repeat("b", 64)
	fails(t, s, "qa", wrong, ErrDenied)
	ok(t, s, "qa", d)
	ok(t, s, "release", edit(d.ID, "start"))
	lost := edit(d.ID, "unknown")
	lost.Evidence = "deploy-1"
	ok(t, s, "release", lost)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = fixture(t, dir, cfg)
	replay := ok(t, s, "qa", d)
	if !replay.Replay || replay.Order.State != "unknown" || len(replay.Order.History) != 3 {
		t.Fatal(replay)
	}
	d.Destination = "production"
	fails(t, s, "qa", d, ErrKeyReuse)
	d.Destination = "staging"
	d.ID = "new"
	d.Key = "other"
	fails(t, s, "qa", d, ErrConflict)
	fails(t, s, "release", edit("ship", "submit"), ErrConflict)
	s.now = func() time.Time { return a.Deadline.Add(time.Hour) }
	ack := edit("ship", "reconcile")
	ack.Evidence = "deploy-1"
	ack.Text = "present at recorded destination"
	ok(t, s, "release", ack)
	if state := ok(t, s, "qa", edit("ship", "approve")).Order.State; state != "approved" {
		t.Fatal(state)
	}
}

func TestNoTaskCapabilitiesAndExpiry(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	cleanup := issue("sweep", "cleanup", "janitor", "go-cache")
	ok(t, s, "supervisor", cleanup)
	refuse := edit(cleanup.ID, "deny")
	refuse.Text = "active lease"
	ok(t, s, "janitor", refuse)
	cap := issue("chromium", "capability", "browser", "browser")
	fails(t, s, "coder", cap, ErrInvalid)
	cap.Attempt = "attempt1"
	ok(t, s, "coder", cap)
	s.now = func() time.Time { return cap.Deadline }
	fails(t, s, "browser", edit(cap.ID, "start"), ErrExpired)
	cancel := edit(cap.ID, "cancel")
	cancel.Text = "expired"
	ok(t, s, "coder", cancel)
}

func remember(t *testing.T, s *Store, actor, id, scope, text string, exception bool) {
	t.Helper()
	r := edit(id, "remember")
	r.Text = text
	r.Evidence = "evidence-" + id
	r.Scope = scope
	r.Exception = exception
	ok(t, s, actor, r)
}

func TestScopeRevocationAndVault(t *testing.T) {
	cfg := roster(t)
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, cfg)
	remember(t, s, "alice", "private", "personal", "secret", false)
	remember(t, s, "alice", "dept", "department", "shared\r\n![[doc]]", false)
	remember(t, s, "alice", "global", "project", "visible", false)
	for _, tc := range []struct {
		actor, project string
		count          int
	}{{"alice", "site", 3}, {"bob", "site", 2}, {"qa", "site", 1}, {"alice", "other", 0}} {
		if notes := ok(t, s, tc.actor, Request{Action: "search", Project: tc.project}).Notes; len(notes) != tc.count {
			t.Fatal(tc, notes)
		}
	}
	fails(t, s, "bob", Request{Action: "search", Project: "other"}, ErrDenied)
	if len(ok(t, s, "bob", Request{Action: "search", Query: "secret"}).Notes) > 0 {
		t.Fatal("search leaked private note")
	}
	if len(ok(t, s, "alice", Request{Action: "search", Budget: 1}).Notes) > 0 {
		t.Fatal("selection exceeded budget")
	}
	ad := ok(t, s, "alice", Request{Action: "desk"}).Directory
	bd := ok(t, s, "bob", Request{Action: "desk"}).Directory
	if ad == bd {
		t.Fatal("shared desk")
	}
	out := ok(t, s, "bob", Request{Action: "export"}).Directory
	if _, e := os.Stat(filepath.Join(out, "private.md")); !os.IsNotExist(e) {
		t.Fatal(e)
	}
	data, e := os.ReadFile(filepath.Join(out, "dept.md"))
	if e != nil || !strings.Contains(string(data), "\n    ![[doc]]") {
		t.Fatal(e, string(data))
	}
	cfg.Projects["site"]["alice"] = Member{"ops", "staff"}
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	s = fixture(t, dir, cfg)
	if len(ok(t, s, "alice", Request{Action: "search"}).Notes) != 1 {
		t.Fatal("revocation failed")
	}
	if ok(t, s, "alice", Request{Action: "desk"}).Directory == ad {
		t.Fatal("old work place")
	}
	if e = os.Symlink(t.TempDir(), filepath.Join(dir, "exports", "site", "ops")); e != nil {
		t.Fatal(e)
	}
	fails(t, s, "alice", Request{Action: "export"}, ErrDenied)
	cfg.Memory = false
	if e = s.Close(); e != nil {
		t.Fatal(e)
	}
	s = fixture(t, dir, cfg)
	fails(t, s, "alice", Request{Action: "search"}, ErrDisabled)
	ok(t, s, "supervisor", issue("cleanup", "cleanup", "janitor", "cache"))
}

func TestReviewAndRollback(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	remember(t, s, "alice", "a", "personal", "same", false)
	remember(t, s, "qa", "b", "department", "same", false)
	remember(t, s, "bob", "c", "personal", "same", true)
	remember(t, s, "qa", "d", "department", "diff", false)
	r := issue("compare", "review", "librarian", "browser")
	r.Sources = []string{"a", "b", "c", "d"}
	fails(t, s, "alice", r, ErrDenied)
	ok(t, s, "editor", r)
	read := Request{Action: "search", ID: r.ID}
	fails(t, s, "librarian", read, ErrDenied)
	ok(t, s, "librarian", edit(r.ID, "start"))
	if len(ok(t, s, "librarian", read).Notes) != 4 {
		t.Fatal("sources missing")
	}
	fails(t, s, "librarian", Request{Action: "export", ID: r.ID}, ErrDenied)
	fails(t, s, "editor", read, ErrDenied)
	now := s.now
	s.now = func() time.Time { return r.Deadline }
	fails(t, s, "librarian", read, ErrDenied)
	s.now = now
	propose := edit(r.ID, "submit")
	propose.Text = "verify readiness"
	propose.Evidence = "analysis1"
	ok(t, s, "librarian", propose)
	fails(t, s, "librarian", read, ErrDenied)
	if len(ok(t, s, "coder", Request{Action: "search"}).Notes) != 0 {
		t.Fatal("unapproved rule visible")
	}
	fails(t, s, "librarian", edit(r.ID, "approve"), ErrDenied)
	ok(t, s, "editor", edit(r.ID, "approve"))
	for actor, want := range map[string]int{"qa": 2, "alice": 1, "bob": 2, "coder": 1} {
		notes := ok(t, s, actor, Request{Action: "search"}).Notes
		if len(notes) != want || notes[0].Text != propose.Text {
			t.Fatal(actor, notes)
		}
	}
	undo := edit(r.ID, "rollback")
	undo.Text = "regression"
	ok(t, s, "editor", undo)
	if notes := ok(t, s, "alice", Request{Action: "search"}).Notes; len(notes) != 1 || notes[0].ID != "a" {
		t.Fatal(notes)
	}
	if len(ok(t, s, "coder", Request{Action: "search"}).Notes) != 0 {
		t.Fatal("withdrawn rule visible")
	}
}

func TestConcurrentReplays(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	a, b := fixture(t, dir, roster(t)), fixture(t, dir, roster(t))
	r := issue("sweep", "cleanup", "janitor", "cache")
	r.Project = "site"
	ch := make(chan error, 2)
	for _, s := range []*Store{a, b} {
		go func() { _, err := s.Do(t.Context(), "supervisor", r); ch <- err }()
	}
	for range 2 {
		if err := <-ch; err != nil {
			t.Fatal(err)
		}
	}
	if len(ok(t, a, "janitor", Request{Action: "inbox"}).Inbox) != 1 {
		t.Fatal("duplicate order")
	}
}

func TestPolicyAndReviewRevocation(t *testing.T) {
	cfg := roster(t)
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, cfg)
	fails(t, s, "supervisor", issue("bad", "cleanup", "janitor", "all"), ErrDenied)
	ok(t, s, "supervisor", issue("sweep", "cleanup", "janitor", "cache"))
	remember(t, s, "alice", "a", "personal", "one", false)
	remember(t, s, "bob", "b", "personal", "two", false)
	r := issue("verify", "review", "librarian", "browser")
	r.Sources = []string{"a", "b"}
	ok(t, s, "editor", r)
	ok(t, s, "librarian", edit(r.ID, "start"))
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	delete(cfg.Projects["site"], "editor")
	delete(cfg.Policies, "site")
	s = fixture(t, dir, cfg)
	fails(t, s, "janitor", edit("sweep", "start"), ErrDenied)
	fails(t, s, "librarian", Request{Action: "search", ID: "verify"}, ErrDenied)
}

func TestRoleContext(t *testing.T) {
	cfg := roster(t)
	s := fixture(t, filepath.Join(t.TempDir(), "office"), cfg)
	for actor, m := range cfg.Projects["site"] {
		r := Request{Action: "context"}
		brief := ok(t, s, actor, r).Context
		if brief.Member != m || !strings.Contains(brief.Skill, "name: office-"+m.Role+"\n") {
			t.Fatal(actor, brief)
		}
	}
	assignment := issue("verify", "research", "bob", "browser")
	ok(t, s, "alice", assignment)
	if len(ok(t, s, "bob", Request{Action: "context"}).Context.Work) != 1 {
		t.Fatal("missing assignment")
	}
	if len(ok(t, s, "qa", Request{Action: "context"}).Context.Work) != 0 {
		t.Fatal("peer work leaked")
	}
	ok(t, s, "bob", edit("verify", "start"))
	send := edit("verify", "submit")
	send.Text = "done"
	send.Evidence = "fact-01"
	ok(t, s, "bob", send)
	if len(ok(t, s, "alice", Request{Action: "context"}).Context.Work) != 1 {
		t.Fatal("missing approval")
	}
}

func TestRejectedPackageCannotShip(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	a := issue("test", "acceptance", "qa", strings.Repeat("b", 64))
	a.Attempt = "attempt-3"
	ok(t, s, "coder", a)
	ok(t, s, "qa", edit("test", "start"))
	send := edit("test", "submit")
	send.Text = "regression"
	send.Evidence = "test-3"
	send.Verdict = "fail"
	ok(t, s, "qa", send)
	ok(t, s, "coder", edit("test", "approve"))
	d := issue("ship", "delivery", "release", a.Subject)
	d.Destination = "staging"
	d.Attempt = a.Attempt
	d.Parent = a.ID
	fails(t, s, "qa", d, ErrDenied)
}

func TestRuleLineage(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	remember(t, s, "alice", "a", "personal", "one", false)
	remember(t, s, "qa", "b", "department", "two", false)
	for _, id := range []string{"v1", "v2", "other"} {
		review := issue(id, "review", "librarian", "browser")
		review.Sources = []string{"a", "b"}
		ok(t, s, "editor", review)
		ok(t, s, "librarian", edit(id, "start"))
		submission := edit(id, "submit")
		submission.Text = id
		submission.Evidence = "proof"
		ok(t, s, "librarian", submission)
		if id == "v1" {
			ok(t, s, "editor", edit(id, "approve"))
		}
	}
	ok(t, s, "editor", edit("v2", "approve"))
	fails(t, s, "editor", edit("other", "approve"), ErrConflict)
	undo := edit("v1", "rollback")
	undo.Text = "regression"
	fails(t, s, "editor", undo, ErrConflict)
	undo.ID = "v2"
	ok(t, s, "editor", undo)
	if notes := ok(t, s, "coder", Request{Action: "search"}).Notes; len(notes) != 1 || notes[0].Text != "v1" {
		t.Fatal(notes)
	}
}

func TestOneAssignmentWithCurrentPolicy(t *testing.T) {
	cfg := roster(t)
	dir := filepath.Join(t.TempDir(), "office")
	s := fixture(t, dir, cfg)
	read := Request{Action: "assignment", ID: "one"}
	r := issue("one", "capability", "browser", "browser")
	r.Attempt = "attempt-3"
	ok(t, s, "coder", r)
	fails(t, s, "browser", read, ErrDenied)
	ok(t, s, "browser", edit(r.ID, "start"))
	for _, actor := range []string{"coder", "bob", "qa"} {
		fails(t, s, actor, read, ErrDenied)
	}
	fails(t, s, "browser", Request{Action: "assignment", Project: "other", ID: "one"}, ErrDenied)
	if one := ok(t, s, "browser", read).Context; len(one.Work) != 1 || one.Work[0].ID != "one" || one.Work[0].State != "running" {
		t.Fatal(one)
	}
	s.now = func() time.Time { return r.Deadline }
	fails(t, s, "browser", read, ErrExpired)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	delete(cfg.Policies, "site")
	s = fixture(t, dir, cfg)
	fails(t, s, "browser", read, ErrDenied)
}

func TestAssignmentOmitsUnrelatedData(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	remember(t, s, "alice", "private", "personal", "private-source-content", false)
	remember(t, s, "bob", "private2", "personal", "not-public", false)
	r := issue("check", "review", "librarian", "browser")
	r.Sources = []string{"private", "private2"}
	ok(t, s, "editor", r)
	ok(t, s, "librarian", edit(r.ID, "start"))
	selection := Request{Action: "assignment", ID: r.ID}
	data, err := json.Marshal(ok(t, s, "librarian", selection).Context)
	if err != nil || strings.Contains(string(data), "private") || strings.Contains(string(data), "check-start") {
		t.Fatal(err, string(data))
	}
	cancel := edit(r.ID, "cancel")
	cancel.Text = "withdraw"
	ok(t, s, "editor", cancel)
	fails(t, s, "librarian", selection, ErrDenied)
	unsafe := issue("bad", "research", "alice", "topic")
	unsafe.Expected = "Authorization: Bearer abc1234567890"
	ok(t, s, "bob", unsafe)
	ok(t, s, "alice", edit(unsafe.ID, "start"))
	fails(t, s, "alice", Request{Action: "assignment", ID: "bad"}, ErrDenied)
}

func TestExpiredAcceptanceCannotBeApproved(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	a := issue("verify", "acceptance", "qa", strings.Repeat("b", 64))
	a.Attempt = "attempt-3"
	ok(t, s, "coder", a)
	ok(t, s, "qa", edit("verify", "start"))
	send := edit("verify", "submit")
	send.Text, send.Evidence, send.Verdict = "passed", a.Attempt, "pass"
	ok(t, s, "qa", send)
	cancel := edit("verify", "cancel")
	cancel.Text = "expired"
	fails(t, s, "coder", cancel, ErrConflict)
	s.now = func() time.Time { return a.Deadline }
	fails(t, s, "coder", edit("verify", "approve"), ErrExpired)
	ok(t, s, "coder", cancel)
	if got := ok(t, s, "coder", cancel); !got.Replay || got.Order.State != "cancelled" || len(got.Order.History) != 4 {
		t.Fatal(got)
	}
}
