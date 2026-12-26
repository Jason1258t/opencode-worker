package office

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func researchGrant() ResearchGrant {
	return ResearchGrant{Project: "site", Supervisor: "supervisor", Sender: "alice", Actor: "scout", Subject: "models", Adapter: "search-v1"}
}

func TestResearchGrantAndAssignment(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	cfg := roster(t)
	cfg.Projects["other"] = cfg.Projects["site"]
	s := fixture(t, dir, cfg)
	r := issue("find", "research", "scout", "models")
	fails(t, s, "coder", r, ErrDenied)
	fails(t, s, "scout", issue("publish", "review", "librarian", "models"), ErrDenied)
	ok(t, s, "alice", r)
	brief := ok(t, s, "scout", Request{Action: "context"}).Context
	if !strings.Contains(brief.Skill, "office-researcher") || len(brief.Work) != 1 || brief.Work[0].ID != "find" {
		t.Fatal(brief)
	}
	fails(t, s, "bob", Request{Action: "show", ID: r.ID}, ErrDenied)
	g := researchGrant()
	denied := func(g ResearchGrant, want error) {
		t.Helper()
		_, err := s.RunResearch(t.Context(), g, r.ID, func(context.Context, Job) (Finding, error) {
			t.Fatal("unauthorized lookup")
			return Finding{}, nil
		})
		if !errors.Is(err, want) {
			t.Fatalf("%+v: %v, want %v", g, err, want)
		}
	}
	for _, mutate := range []func(*ResearchGrant){
		func(g *ResearchGrant) { g.Project = "other" },
		func(g *ResearchGrant) { g.Supervisor = "alice" },
		func(g *ResearchGrant) { g.Sender = "bob" },
		func(g *ResearchGrant) { g.Actor = "bob" },
		func(g *ResearchGrant) { g.Subject = "elsewhere" },
	} {
		copy := g
		mutate(&copy)
		denied(copy, ErrDenied)
	}
	s.now = func() time.Time { return r.Deadline }
	denied(g, ErrExpired)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	cfg.Projects["site"]["alice"] = Member{Role: "staff", Department: "another"}
	s = fixture(t, dir, cfg)
	denied(g, ErrDenied)
}

func TestResearchRecoverReceiptBeforeSubmission(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	cfg := roster(t)
	s := fixture(t, dir, cfg)
	g := researchGrant()
	ok(t, s, "alice", issue("find", "research", "scout", "models"))
	p := Plan{Project: g.Project, Supervisor: g.Supervisor, Bindings: []Binding{{Actor: g.Actor, Kind: "research", Subject: g.Subject, Adapter: g.Adapter}}}
	never := func(context.Context, Job) (Finding, error) { t.Fatal("repeated lookup"); return Finding{}, nil }
	job, _, err := s.researchJob(t.Context(), p, g, "find", never)
	if err != nil {
		t.Fatal(err)
	}
	want := Finding{Text: "public evidence", Evidence: "proof-1"}
	if err := s.recordReceipt(t.Context(), p, job, want); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = fixture(t, dir, cfg)
	changed := g
	changed.Adapter = "search-v2"
	if _, err := s.RunResearch(t.Context(), changed, "find", never); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	for range 2 {
		got, err := s.RunResearch(t.Context(), g, "find", never)
		if err != nil || got != want {
			t.Fatal(got, err)
		}
	}
	order := ok(t, s, "alice", Request{Action: "show", ID: "find"}).Order
	if order.State != "submitted" || len(order.History) != 4 || order.History[3].Evidence != want.Evidence {
		t.Fatal(order)
	}
	ok(t, s, "alice", edit("find", "approve"))
	if got, err := s.RunResearch(t.Context(), g, "find", never); err != nil || got != want {
		t.Fatal(got, err)
	}
}

func TestResearchManualReplyIsNotReceipt(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	ok(t, s, "alice", issue("find", "research", "scout", "models"))
	ok(t, s, "scout", edit("find", "start"))
	reply := edit("find", "submit")
	reply.Text, reply.Evidence = "manual", "source"
	ok(t, s, "scout", reply)
	_, err := s.RunResearch(t.Context(), researchGrant(), "find", func(context.Context, Job) (Finding, error) {
		t.Fatal("repeated lookup")
		return Finding{}, nil
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestResearchRequiresMatchingConfirmation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	cfg := roster(t)
	s := fixture(t, dir, cfg)
	g := researchGrant()
	ok(t, s, "alice", issue("find", "research", "scout", "models"))
	ctx := t.Context()
	want := Finding{Text: "local sources", Evidence: "proof-1"}
	if _, err := s.CollectResearch(ctx, g, "find", nil); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if err := s.ConfirmResearch(ctx, g, "find", want.Evidence); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if got, err := s.CollectResearch(ctx, g, "find", func(context.Context, Job) (Finding, error) {
		return want, nil
	}); err != nil || got != want {
		t.Fatal(got, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = fixture(t, dir, cfg)
	s.now = func() time.Time { return time.Now().Add(60 * 24 * time.Hour) }
	if err := s.ConfirmResearch(ctx, g, "find", "wrong-proof"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if got, err := s.CollectResearch(ctx, g, "find", nil); err != nil || got != want {
		t.Fatal(got, err)
	}
	show := Request{Action: "show", ID: "find"}
	if o := ok(t, s, "alice", show).Order; o.State != "unknown" {
		t.Fatal(o)
	}
	for range 2 {
		if err := s.ConfirmResearch(ctx, g, "find", want.Evidence); err != nil {
			t.Fatal(err)
		}
	}
	if o := ok(t, s, "alice", show).Order; o.State != "submitted" || len(o.History) != 4 || o.History[3].Text != want.Text {
		t.Fatal(o)
	}
}
