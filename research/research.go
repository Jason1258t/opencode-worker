// Package research selects public sources for authorized office orders.
package research

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"forge.local/search"
	"forge.local/worker/office"
)

// Plan is supplied by the operator. Orders never supply search parameters.
type Plan struct {
	Project    string    `json:"project"`
	Supervisor string    `json:"supervisor"`
	Endpoint   string    `json:"endpoint"`
	Bindings   []Binding `json:"bindings"`
}

type Binding struct {
	Sender  string   `json:"sender"`
	Actor   string   `json:"actor"`
	Subject string   `json:"subject"`
	Purpose string   `json:"purpose"`
	Query   string   `json:"query"`
	Domains []string `json:"domains"`
	Limit   int      `json:"limit"`
}

type Result struct {
	Brief    json.RawMessage `json:"brief"`
	Evidence string          `json:"evidence"`
}

var (
	ErrPlan   = errors.New("research: invalid or missing binding")
	ErrSearch = errors.New("research: no confirmed search response")
	id        = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)
	query     = regexp.MustCompile(`^[\pL\pN][\pL\pN .,+_()-]{0,199}$`)
	domain    = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
)

func (p Plan) topics(project string) (map[string]Binding, error) {
	port, ok := strings.CutPrefix(p.Endpoint, "http://127.0.0.1:")
	n, err := strconv.ParseUint(port, 10, 16)
	if !ok || err != nil || n == 0 || p.Project != project || !id.MatchString(project) || !id.MatchString(p.Supervisor) {
		return nil, ErrPlan
	}
	topics := make(map[string]Binding)
	for _, b := range p.Bindings {
		if !id.MatchString(b.Sender) || !id.MatchString(b.Actor) || !id.MatchString(b.Subject) || unsafeText(b.Subject) ||
			b.Purpose != "project" && b.Purpose != "model" || b.Limit < 1 || b.Limit > 10 ||
			!query.MatchString(b.Query) || strings.Join(strings.Fields(b.Query), " ") != b.Query || unsafeText(b.Query) || len(b.Domains) == 0 {
			return nil, ErrPlan
		}
		for _, d := range b.Domains {
			if len(d) > 253 || !domain.MatchString(d) || strings.HasSuffix(d, ".local") || strings.HasSuffix(d, ".localhost") || strings.HasSuffix(d, ".internal") {
				return nil, ErrPlan
			}
		}
		if _, exists := topics[b.Subject]; exists {
			return nil, ErrPlan
		}
		topics[b.Subject] = b
	}
	return topics, nil
}

func (p Plan) selectBinding(project, subject string) (Binding, error) {
	topics, err := p.topics(project)
	b, ok := topics[subject]
	if err != nil || !ok {
		return Binding{}, ErrPlan
	}
	return b, nil
}

// Run returns the exact JSON submitted to the office, including on replay.
// The caller authenticates the operator before supplying a store and plan.
func Run(ctx context.Context, store *office.Store, plan Plan, project, subject, order string) (Result, error) {
	b, err := plan.selectBinding(project, subject)
	if err != nil {
		return Result{}, err
	}
	engine, err := search.NewSearXNG(plan.Endpoint)
	if err != nil {
		return Result{}, ErrPlan
	}
	return execute(ctx, store, plan, b, order, engine)
}

func execute(ctx context.Context, store *office.Store, p Plan, b Binding, order string, engine search.Engine) (Result, error) {
	f, err := store.RunResearch(ctx, p.grant(b), order, b.search(engine))
	if err != nil {
		return Result{}, err
	}
	return Result{Brief: json.RawMessage(f.Text), Evidence: f.Evidence}, nil
}

func (p Plan) grant(b Binding) office.ResearchGrant {
	policy, _ := json.Marshal(b) // Binding contains only JSON primitives.
	key := sha256.Sum256(append(policy, p.Endpoint...))
	return office.ResearchGrant{Project: p.Project, Supervisor: p.Supervisor, Sender: b.Sender,
		Actor: b.Actor, Subject: b.Subject, Adapter: fmt.Sprintf("research-v1-%x", key)}
}

func (b Binding) search(engine search.Engine) office.Adapter {
	return func(ctx context.Context, _ office.Job) (office.Finding, error) {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		rows, err := engine.Search(ctx, b.Query, b.Limit)
		if err != nil || ctx.Err() != nil {
			return office.Finding{}, ErrSearch
		}
		return summarize(b, rows)
	}
}
