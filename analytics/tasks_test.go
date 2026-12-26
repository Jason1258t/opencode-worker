package analytics

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func readTasks(t *testing.T) []TaskRecord {
	t.Helper()
	f, err := os.Open("testdata/tasks.ndjson")
	must(t, err)
	defer f.Close()
	dec := json.NewDecoder(f)
	dec.DisallowUnknownFields()
	var tasks []TaskRecord
	for dec.More() {
		var r TaskRecord
		must(t, dec.Decode(&r))
		tasks = append(tasks, r)
	}
	return tasks
}

func TestSupervisorComparisons(t *testing.T) {
	s := tempStore(t)
	ctx := t.Context()
	for _, r := range readTasks(t) {
		must(t, s.RecordTask(ctx, r))
		must(t, s.RecordTask(ctx, r))
	}
	reviews, err := s.Recommend(ctx, Search{})
	must(t, err)
	if len(reviews) != 1 || !reviews[0].ReviewOnly || len(reviews[0].Proposals) != 1 {
		t.Fatal(reviews)
	}
	r := reviews[0]
	if r.Proposals[0].Candidate.Skills["go"] != "v2" || r.Proposals[0].From.Model != "fixture-a" {
		t.Fatal(r.Proposals)
	}
	c := r.Comparisons[0]
	if *c.Spend.Known != 4200 || *c.CostPerAccepted != 840 || len(c.Accepted) != 5 || c.Rejected != 1 ||
		*c.Accepted[0].CostMicrosUSD != 1200 || c.Accepted[0].Attempts != 2 || *c.CPU.Known != 1750 ||
		*c.PeakRSS.Known != 32 || *c.Output.Known != 910 {
		t.Fatal(c)
	}
	if *r.Comparisons[1].CostPerAccepted != 600 {
		t.Fatal(r)
	}
	q := Search{Project: "fixture", Origin: "benchmark", TaskID: "run-a1"}
	reviews, err = s.Recommend(ctx, q)
	must(t, err)
	if len(reviews) != 1 || len(reviews[0].Proposals) != 0 || len(reviews[0].Comparisons[0].Accepted) != 4 {
		t.Fatal(reviews)
	}
	if n, err := s.Pending(ctx); err != nil || n != 0 {
		t.Fatal("task evidence must stay local", n, err)
	}
}

func TestEvidenceChecks(t *testing.T) {
	s := tempStore(t)
	ctx := t.Context()
	r := readTasks(t)[0]
	receipt := r.Receipt
	r.Receipt = nil
	must(t, s.RecordTask(ctx, r))
	review, err := s.Recommend(ctx, Search{})
	must(t, err)
	if review[0].Comparisons[0].Unconfirmed != 1 || review[0].Comparisons[0].CostPerAccepted != nil {
		t.Fatal(review)
	}
	r.Receipt = receipt
	r.Receipt.PackageSHA256 = strings.Repeat("c", 64)
	if err = s.RecordTask(ctx, r); err != ErrInvalid {
		t.Fatal(err)
	}
	r.Receipt.PackageSHA256 = r.Attempts[1].PackageSHA256
	must(t, s.RecordTask(ctx, r))
	r.Receipt.Decision = "rejected"
	if err = s.RecordTask(ctx, r); err != ErrConflict {
		t.Fatal(err)
	}
	r.TaskID = "copy"
	r.Receipt = nil
	if err = s.RecordTask(ctx, r); err != ErrConflict {
		t.Fatal(err)
	}
	r = readTasks(t)[1]
	r.Receipt.ID = receipt.ID
	if err = s.RecordTask(ctx, r); err != ErrConflict {
		t.Fatal(err)
	}
	// The failed insert must not reserve an attempt outside the transaction.
	r.Receipt.ID = "other"
	must(t, s.RecordTask(ctx, r))
}

func TestMissingAndMixed(t *testing.T) {
	s := tempStore(t)
	ctx := t.Context()
	r := readTasks(t)[0]
	r.ExpectedAttempts++
	r.Attempts[0].Model = "fallback"
	r.Attempts[0].CostMicrosUSD = nil
	must(t, s.RecordTask(ctx, r))
	reviews, err := s.Recommend(ctx, Search{})
	must(t, err)
	c := reviews[0].Comparisons[0]
	if c.Spend.Measured != 1 || *c.Spend.Known != 600 || c.ExpectedAttempts != 3 || c.MissingAttempts != 1 ||
		c.Accepted[0].CostMicrosUSD != nil || c.CostPerAccepted != nil || len(c.Routes) != 2 || len(reviews[0].Proposals) > 0 {
		t.Fatal(c)
	}
}
func TestCohortSeparationAndControls(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*TaskRecord)
	}{
		{"cheaper_but_worse", func(t *TaskRecord) { t.Receipt.Decision = "rejected" }},
		{"different_criteria", func(t *TaskRecord) { t.CriteriaVersion = "new" }},
		{"different_benchmark", func(t *TaskRecord) { t.CaseID = "unmatched" }},
		{"unknown_cost", func(t *TaskRecord) { t.Attempts[0].CostMicrosUSD = nil }},
		{"missing_acceptance", func(t *TaskRecord) { t.Receipt = nil }},
		{"unknown_skills", func(t *TaskRecord) { t.Attempts[0].Skills = nil }},
	} {
		t.Run(test.name, func(t *testing.T) {
			s := tempStore(t)
			ctx := t.Context()
			for _, r := range readTasks(t) {
				if r.TaskID == "run-b1" {
					test.change(&r)
				}
				must(t, s.RecordTask(ctx, r))
				if r.TaskID == "run-a1" {
					r.Origin = "live"
					r.CaseID = ""
					must(t, s.RecordTask(ctx, r))
				}
			}
			reviews, err := s.Recommend(ctx, Search{})
			must(t, err)
			if len(reviews) < 2 {
				t.Fatal("mixed live and benchmark")
			}
			for _, r := range reviews {
				if len(r.Proposals) != 0 {
					t.Fatal(r)
				}
			}
			live, err := s.Recommend(ctx, Search{Origin: "live"})
			must(t, err)
			if len(live) != 1 || live[0].Comparisons[0].Tasks != 1 {
				t.Fatal(live)
			}
		})
	}
}

func TestDemoFallbackWithinOneAttempt(t *testing.T) {
	ctx := t.Context()
	s := tempStore(t)
	for _, r := range readTasks(t) {
		r.Origin = "demo"
		r.CaseID = ""
		must(t, s.RecordTask(ctx, r))
	}
	reviews, err := s.Recommend(ctx, Search{Origin: "demo"})
	must(t, err)
	if len(reviews) != 1 || len(reviews[0].Proposals) > 0 {
		t.Fatal(reviews)
	}
	x := readTasks(t)[1]
	x.Origin = "demo"
	x.Project = "mixed"
	x.CaseID = ""
	x.Attempts[0].Fallbacks = []Route{{Model: "second", Harness: "opencode"}}
	x.Attempts[0].CostMicrosUSD = nil
	must(t, s.RecordTask(ctx, x))
	mixed, err := s.Recommend(ctx, Search{Project: "mixed", Origin: "demo"})
	must(t, err)
	c := mixed[0].Comparisons[0]
	if len(c.Routes) != 2 || c.ExpectedAttempts != 1 || c.Spend.Known != nil || len(c.Accepted) != 1 {
		t.Fatal(c)
	}
	x.Attempts[0].Fallbacks[0].Model = "sk-private"
	if err = s.RecordTask(ctx, x); err != ErrInvalid {
		t.Fatal(err)
	}
}
