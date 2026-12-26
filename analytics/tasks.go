package analytics

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// Cohort describes the work before routing. Criteria and resources must match.
type Cohort struct {
	Project         string `json:"project"`
	Origin          string `json:"origin"`
	Kind            string `json:"kind"`
	Difficulty      string `json:"difficulty"`
	CriteriaVersion string `json:"criteriaVersion"`
	Environment     string `json:"environment"`
}

type Route struct {
	Model   string            `json:"model"`
	Harness string            `json:"harness"`
	Skills  map[string]string `json:"skills"`
}

type Effort struct {
	Route
	// Fallbacks are ordered route changes within one worker attempt.
	Fallbacks     []Route `json:"fallbacks,omitempty"`
	AttemptID     string  `json:"attemptId"`
	PackageSHA256 string  `json:"packageSha256,omitempty"`
	DurationMs    *int64  `json:"durationMs,omitempty"`
	CPUMs         *int64  `json:"cpuMs,omitempty"`
	PeakRSSMiB    *int64  `json:"peakRssMiB,omitempty"`
	InputTokens   *int64  `json:"inputTokens,omitempty"`
	OutputTokens  *int64  `json:"outputTokens,omitempty"`
	CostMicrosUSD *int64  `json:"costMicrosUsd,omitempty"`
}

// Receipt is provided by a trusted acceptance service, not by the model.
type Receipt struct {
	ID            string `json:"id"`
	AttemptID     string `json:"attemptId"`
	PackageSHA256 string `json:"packageSha256"`
	Decision      string `json:"decision"`
}

// TaskRecord represents one complete task including earlier failed attempts.
// Different benchmark runs use distinct task IDs and share case IDs.
type TaskRecord struct {
	Cohort
	TaskID           string   `json:"taskId"`
	CaseID           string   `json:"caseId,omitempty"`
	ExpectedAttempts int      `json:"expectedAttempts"`
	Attempts         []Effort `json:"attempts"`
	Receipt          *Receipt `json:"receipt,omitempty"`
}

func (r Route) valid() bool {
	if !validID(r.Harness) || !model.MatchString(r.Model) || secret.MatchString(r.Model) || len(r.Skills) > 32 {
		return false
	}
	for k, v := range r.Skills {
		if !validID(k) || !validID(v) {
			return false
		}
	}
	return true
}

func (r TaskRecord) valid() bool {
	if r.Origin != "live" && r.Origin != "benchmark" && r.Origin != "demo" {
		return false
	}
	if r.Origin == "benchmark" && !validID(r.CaseID) || r.Origin != "benchmark" && r.CaseID != "" {
		return false
	}
	for _, v := range []string{r.Project, r.Kind, r.Difficulty, r.CriteriaVersion, r.Environment, r.TaskID} {
		if !validID(v) {
			return false
		}
	}
	if len(r.Attempts) == 0 || len(r.Attempts) > r.ExpectedAttempts || r.ExpectedAttempts > 128 {
		return false
	}
	seen := map[string]bool{}
	for _, a := range r.Attempts {
		if !validID(a.AttemptID) || seen[a.AttemptID] || !a.Route.valid() || len(a.Fallbacks) > 32 ||
			a.PackageSHA256 != "" && !digest.MatchString(a.PackageSHA256) {
			return false
		}
		seen[a.AttemptID] = true
		for _, fallback := range a.Fallbacks {
			if !fallback.valid() {
				return false
			}
		}
		for _, n := range []*int64{a.DurationMs, a.CPUMs, a.PeakRSSMiB, a.InputTokens, a.OutputTokens, a.CostMicrosUSD} {
			if !validMetric(n) {
				return false
			}
		}
	}
	if x := r.Receipt; x != nil {
		last := r.Attempts[len(r.Attempts)-1]
		return validID(x.ID) && (x.Decision == "accepted" || x.Decision == "rejected") &&
			last.AttemptID == x.AttemptID && last.PackageSHA256 != "" && last.PackageSHA256 == x.PackageSHA256
	}
	return true
}

const taskSchema = `
 CREATE TABLE IF NOT EXISTS task_ledger(
  project TEXT NOT NULL,origin TEXT NOT NULL,task TEXT NOT NULL,cohort TEXT NOT NULL,
  receipt TEXT,payload TEXT NOT NULL,
  PRIMARY KEY(project,origin,task),UNIQUE(project,origin,receipt));
 CREATE INDEX IF NOT EXISTS by_cohort ON task_ledger(cohort);
 CREATE TABLE IF NOT EXISTS task_attempts(
  project TEXT NOT NULL,origin TEXT NOT NULL,attempt TEXT NOT NULL,task TEXT NOT NULL,
  PRIMARY KEY(project,origin,attempt));`

func keyJSON(v any) string {
	// Internal types contain only validated strings, bounded integers and string maps.
	b, _ := json.Marshal(v)
	return string(b)
}

// RecordTask is local only. An absent receipt may be supplied later, but
// recorded evidence cannot silently be replaced or charged to another task.
func (s *Store) RecordTask(ctx context.Context, r TaskRecord) error {
	if !r.valid() {
		return ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var old string
	err = tx.QueryRowContext(ctx, "SELECT payload FROM task_ledger WHERE project=? AND origin=? AND task=?", r.Project, r.Origin, r.TaskID).Scan(&old)
	var receipt any
	if r.Receipt != nil {
		receipt = r.Receipt.ID
	}
	payload := keyJSON(r)
	var write sql.Result
	if err == nil {
		if old == payload {
			return nil
		}
		prior := r
		prior.Receipt = nil
		if receipt == nil || keyJSON(prior) != old {
			return ErrConflict
		}
		write, err = tx.ExecContext(ctx, "UPDATE OR IGNORE task_ledger SET receipt=?,payload=? WHERE project=? AND origin=? AND task=?", receipt, payload, r.Project, r.Origin, r.TaskID)
	} else if errors.Is(err, sql.ErrNoRows) {
		for _, a := range r.Attempts {
			res, e := tx.ExecContext(ctx, "INSERT INTO task_attempts VALUES(?,?,?,?) ON CONFLICT DO NOTHING", r.Project, r.Origin, a.AttemptID, r.TaskID)
			if e != nil {
				return e
			}
			if n, e := res.RowsAffected(); e != nil {
				return e
			} else if n != 1 {
				return ErrConflict
			}
		}
		write, err = tx.ExecContext(ctx, "INSERT INTO task_ledger VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING", r.Project, r.Origin, r.TaskID, keyJSON(r.Cohort), receipt, payload)
	}
	if err != nil {
		return err
	}
	if n, err := write.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return ErrConflict
	}
	return tx.Commit()
}
