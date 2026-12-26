package analytics

import (
	"context"
	"encoding/json"
	"sort"
)

type Search struct{ Project, Origin, TaskID string }

type Measurement struct {
	Known    *int64 `json:"known"`
	Measured int    `json:"measured"`
}

func (m *Measurement) add(v *int64, peak bool) {
	if v == nil {
		return
	}
	m.Measured++
	if m.Known == nil {
		m.Known = new(int64)
	}
	if !peak {
		*m.Known += *v
	} else if *m.Known < *v {
		*m.Known = *v
	}
}

type AcceptedTask struct {
	AttemptID     string `json:"attemptId"`
	TaskID        string `json:"taskId"`
	ReceiptID     string `json:"receiptId"`
	SHA256        string `json:"packageSha256"`
	Attempts      int    `json:"attempts"`
	CostMicrosUSD *int64 `json:"costMicrosUsd"`
}

type Comparison struct {
	Routes           []Route        `json:"routes"`
	Tasks            int            `json:"tasks"`
	Accepted         []AcceptedTask `json:"accepted"`
	Rejected         int            `json:"rejected"`
	Unconfirmed      int            `json:"unconfirmed"`
	ExpectedAttempts int            `json:"expectedAttempts"`
	MissingAttempts  int            `json:"missingAttempts"`
	Spend            Measurement    `json:"spendMicrosUsd"`
	Input            Measurement    `json:"inputTokens"`
	Output           Measurement    `json:"outputTokens"`
	Duration         Measurement    `json:"durationMs"`
	CPU              Measurement    `json:"cpuMs"`
	PeakRSS          Measurement    `json:"peakRssMiB"`
	CostPerAccepted  *float64       `json:"costPerAcceptedMicrosUsd"`
	Exclusions       []string       `json:"exclusions"`
	Cases            map[string]int `json:"benchmarkCases,omitempty"`
	manifest         string
}
type Proposal struct {
	Action         string  `json:"action"`
	From           Route   `json:"from"`
	Candidate      Route   `json:"candidate"`
	SavingsPercent float64 `json:"savingsPercent"`
}

type Review struct {
	Cohort
	Comparisons []*Comparison `json:"comparisons"`
	Proposals   []Proposal    `json:"proposals"`
	ReviewOnly  bool          `json:"reviewOnly"`
}

func (c *Comparison) add(t TaskRecord) {
	c.Tasks++
	c.ExpectedAttempts += t.ExpectedAttempts
	c.MissingAttempts += t.ExpectedAttempts - len(t.Attempts)
	if t.CaseID != "" {
		c.Cases[t.CaseID]++
	}
	var spend Measurement
	for _, a := range t.Attempts {
		spend.add(a.CostMicrosUSD, false)
		c.Spend.add(a.CostMicrosUSD, false)
		c.Input.add(a.InputTokens, false)
		c.Output.add(a.OutputTokens, false)
		c.CPU.add(a.CPUMs, false)
		c.Duration.add(a.DurationMs, false)
		c.PeakRSS.add(a.PeakRSSMiB, true)
	}
	switch {
	case t.Receipt == nil:
		c.Unconfirmed++
	case t.Receipt.Decision == "rejected":
		c.Rejected++
	default:
		if spend.Measured != t.ExpectedAttempts {
			spend.Known = nil
		}
		c.Accepted = append(c.Accepted, AcceptedTask{AttemptID: t.Receipt.AttemptID, TaskID: t.TaskID, ReceiptID: t.Receipt.ID, SHA256: t.Receipt.PackageSHA256, Attempts: t.ExpectedAttempts, CostMicrosUSD: spend.Known})
	}
}

func (c *Comparison) finish() {
	c.manifest = keyJSON(c.Cases)
	if c.Unconfirmed == 0 && c.Spend.Measured == c.ExpectedAttempts && len(c.Accepted) > 0 {
		v := float64(*c.Spend.Known) / float64(len(c.Accepted))
		c.CostPerAccepted = &v
	}
	if c.CostPerAccepted == nil {
		c.Exclusions = append(c.Exclusions, "incomplete_cost_or_acceptance")
	}
	if len(c.Accepted) < 5 || len(c.Cases) > 0 && len(c.Cases) < 5 {
		c.Exclusions = append(c.Exclusions, "small_sample")
	}
	if len(c.Routes) > 1 {
		c.Exclusions = append(c.Exclusions, "mixed_routes")
	}
	unknown := false
	for _, profile := range c.Routes {
		if profile.Skills == nil || profile.Model == "unknown" || profile.Harness == "unknown" {
			unknown = true
		}
		for _, version := range profile.Skills {
			if version == "unknown" {
				unknown = true
			}
		}
	}
	if unknown {
		c.Exclusions = append(c.Exclusions, "unknown_profile")
	}
}

func (r *Review) propose() {
	for _, a := range r.Comparisons {
		a.finish()
		if r.Origin == "demo" {
			a.Exclusions = append(a.Exclusions, "demo_only")
		}
	}
	for _, a := range r.Comparisons {
		if len(a.Exclusions) != 0 || *a.CostPerAccepted == 0 {
			continue
		}
		best := a
		for _, b := range r.Comparisons {
			if len(b.Exclusions) != 0 || *b.CostPerAccepted >= *best.CostPerAccepted {
				continue
			}
			// Compare like-for-like benchmark manifests and never trade away acceptance.
			if a.manifest != b.manifest || len(b.Accepted)*a.Tasks < len(a.Accepted)*b.Tasks {
				continue
			}
			best = b
		}
		if *best.CostPerAccepted <= 0.9*(*a.CostPerAccepted) {
			r.Proposals = append(r.Proposals, Proposal{"review_route", a.Routes[0], best.Routes[0], 100 * (1 - *best.CostPerAccepted / *a.CostPerAccepted)})
		}
	}
}

// Recommend only reads evidence. No configuration or scheduler is changed.
func (s *Store) Recommend(ctx context.Context, q Search) ([]Review, error) {
	if q.Project != "" && !validID(q.Project) || q.Origin != "" && q.Origin != "live" && q.Origin != "benchmark" && q.Origin != "demo" {
		return nil, ErrInvalid
	}
	query := "SELECT payload FROM task_ledger WHERE (?='' OR project=?) AND (?='' OR origin=?)"
	args := []any{q.Project, q.Project, q.Origin, q.Origin}
	if q.TaskID != "" {
		if q.Project == "" || q.Origin == "" || !validID(q.TaskID) {
			return nil, ErrInvalid
		}
		var cohort string
		err := s.db.QueryRowContext(ctx, "SELECT cohort FROM task_ledger WHERE project=? AND origin=? AND task=?", q.Project, q.Origin, q.TaskID).Scan(&cohort)
		if err != nil {
			return nil, err
		}
		query += " AND cohort=? AND task<>?"
		args = append(args, cohort, q.TaskID)
	}
	rows, err := s.db.QueryContext(ctx, query+" ORDER BY cohort,task", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	reviews := []Review{}
	var grouped map[string]*Comparison
	for rows.Next() {
		var raw []byte
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		var record TaskRecord
		if err = json.Unmarshal(raw, &record); err != nil {
			return nil, err
		}
		if !record.valid() {
			return nil, ErrInvalid
		}
		if len(reviews) == 0 || reviews[len(reviews)-1].Cohort != record.Cohort {
			reviews = append(reviews, Review{Cohort: record.Cohort, ReviewOnly: true, Proposals: []Proposal{}})
			grouped = map[string]*Comparison{}
		}
		r := &reviews[len(reviews)-1]
		routes := []Route{}
		previous := ""
		for _, a := range record.Attempts {
			for _, step := range append([]Route{a.Route}, a.Fallbacks...) {
				k := keyJSON(step)
				if k != previous {
					routes = append(routes, step)
					previous = k
				}
			}
		}
		k := keyJSON(routes)
		if grouped[k] == nil {
			grouped[k] = &Comparison{Routes: routes, Cases: map[string]int{}, Accepted: []AcceptedTask{}, Exclusions: []string{}}
			r.Comparisons = append(r.Comparisons, grouped[k])
		}
		grouped[k].add(record)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for i := range reviews {
		r := &reviews[i]
		sort.Slice(r.Comparisons, func(i, j int) bool { return keyJSON(r.Comparisons[i].Routes) < keyJSON(r.Comparisons[j].Routes) })
		r.propose()
	}
	return reviews, nil
}
