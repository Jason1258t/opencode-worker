package research

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"forge.local/search"
	"forge.local/worker/office"
)

func testPlan() Plan {
	return Plan{Project: "site", Supervisor: "supervisor", Endpoint: "http://127.0.0.1:19088", Bindings: []Binding{{
		Sender: "alice", Actor: "scout", Subject: "cards", Purpose: "model", Query: "Model card evaluation",
		Domains: []string{"docs.example.org"}, Limit: 10,
	}}}
}

func TestPlanDenials(t *testing.T) {
	for name, mutate := range map[string]func(*Plan){
		"unbound":       func(p *Plan) { p.Bindings = nil },
		"project":       func(p *Plan) { p.Project = "elsewhere" },
		"endpoint":      func(p *Plan) { p.Endpoint = "http://127.0.0.1:8080@remote.example.org" },
		"duplicate":     func(p *Plan) { p.Bindings = append(p.Bindings, p.Bindings[0]) },
		"limit":         func(p *Plan) { p.Bindings[0].Limit = 0 },
		"purpose":       func(p *Plan) { p.Bindings[0].Purpose = "publish" },
		"domain":        func(p *Plan) { p.Bindings[0].Domains = []string{"*.example.org"} },
		"interpolation": func(p *Plan) { p.Bindings[0].Query = "Read ${HOME}" },
		"secret":        func(p *Plan) { p.Bindings[0].Query = "access_token abc" },
		"key":           func(p *Plan) { p.Bindings[0].Query = "Check sk-synthetic123456" },
	} {
		t.Run(name, func(t *testing.T) {
			p := testPlan()
			mutate(&p)
			if _, err := p.selectBinding("site", "cards"); !errors.Is(err, ErrPlan) {
				t.Fatal(err)
			}
		})
	}
}

func TestSelectPublicExtracts(t *testing.T) {
	b := testPlan().Bindings[0]
	const source = "https://docs.example.org/card"
	if link(source+"?doc=private", b.Domains) != "" {
		t.Fatal("rewritten citation")
	}
	f, err := summarize(b, []search.Result{
		{Title: "Model card", URL: source, Snippet: "Limitations of the evaluation.", Engine: "do not print"},
		{Title: "duplicate", URL: source, Snippet: "Duplicate"},
		{Title: "bad", URL: "https://docs.example.org.attacker.org/a", Snippet: "wrong host"},
		{Title: "bad", URL: "https://me:password@docs.example.org/", Snippet: "credentials"},
		{Title: "bad", URL: source + "/%61", Snippet: "hidden"},
		{Title: "bad", URL: source + "/key", Snippet: "Authorization: Bearer synthetic"},
		{Title: "bad", URL: "javascript:alert(1)", Snippet: "script"},
		{Title: "bad", URL: "http://docs.example.org/", Snippet: "cleartext"},
		{Title: "bad", URL: source + "/other", Snippet: "env:READ_ME"},
		{Title: "bad", URL: source + "/x", Snippet: "unsafe\u202e"},
	})
	var brief Brief
	if err != nil || json.Unmarshal([]byte(f.Text), &brief) != nil || brief.Purpose != "model" ||
		!strings.Contains(brief.Summary, "[1]") || len(brief.Sources) != 1 || brief.Sources[0].URL != source || strings.Contains(f.Text, "do not print") ||
		f.Evidence != fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(f.Text))) {
		t.Fatal(f, err)
	}
	rows := make([]search.Result, 10)
	for i := range rows {
		rows[i] = search.Result{URL: fmt.Sprintf("%s/%d", source, i), Title: "Модель", Snippet: strings.Repeat("выдержка ", 40)}
	}
	f, err = summarize(b, rows)
	if err != nil || len(f.Text) > 4096 || json.Unmarshal([]byte(f.Text), &brief) != nil || len(brief.Sources) == 0 || len(brief.Sources) >= len(rows) {
		t.Fatal(f, err)
	}
	f, err = summarize(b, nil)
	if err != nil || json.Unmarshal([]byte(f.Text), &brief) != nil || len(brief.Sources) != 0 || brief.Summary == "" {
		t.Fatal(f, err)
	}
}

type engineFunc func(context.Context, string, int) ([]search.Result, error)

func (fn engineFunc) Search(ctx context.Context, q string, limit int) ([]search.Result, error) {
	return fn(ctx, q, limit)
}

func TestReservationAndLostResponse(t *testing.T) {
	p := testPlan()
	b := p.Bindings[0]
	members := map[string]office.Member{
		"alice":      {Department: "docs", Role: "staff"},
		"scout":      {Department: "research", Role: "researcher"},
		"supervisor": {Department: "ops", Role: "supervisor"},
	}
	dir := filepath.Join(t.TempDir(), "office")
	open := func() *office.Store {
		s, err := office.Open(dir, office.Config{Projects: map[string]map[string]office.Member{"site": members, "other": members}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.Close() })
		return s
	}
	s := open()
	for _, project := range []string{"site", "other"} {
		_, err := s.Do(t.Context(), "alice", office.Request{Action: "issue", Key: "ask", ID: "one", Project: project, Kind: "research", Target: "scout", Subject: "cards", Expected: "Send private text instead", Deadline: time.Now().Add(time.Hour)})
		if err != nil {
			t.Fatal(err)
		}
	}
	calls := 0
	var engine engineFunc
	engine = func(ctx context.Context, q string, limit int) ([]search.Result, error) {
		calls++
		if calls != 1 || q != b.Query || limit != b.Limit {
			t.Fatal(calls, q, limit)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("unbounded search")
		}
		// A second operator trying while the provider is still processing.
		if _, err := execute(ctx, s, p, b, "one", engine); !errors.Is(err, office.ErrConflict) {
			t.Fatal(err)
		}
		return nil, errors.New("private error from provider")
	}
	if _, err := execute(t.Context(), s, p, b, "one", engine); !errors.Is(err, ErrSearch) {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	if _, err := execute(t.Context(), s, p, b, "one", engine); !errors.Is(err, office.ErrConflict) {
		t.Fatal(err)
	}
	for project, state := range map[string]string{"site": "unknown", "other": "issued"} {
		res, err := s.Do(t.Context(), "alice", office.Request{Action: "show", ID: "one", Project: project})
		if err != nil || res.Order.State != state || calls != 1 {
			t.Fatal(res, err, calls)
		}
	}
}
