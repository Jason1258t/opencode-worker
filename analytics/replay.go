package analytics

import (
	"context"
	"regexp"
)

// Trace is an offline recording without prompts, responses or command output.
// Times are offsets from request start. A quality check is optional.
type Trace struct {
	ID           string  `json:"id"`
	Model        string  `json:"model"`
	Harness      string  `json:"harness"`
	Deltas       []Delta `json:"deltas"`
	DurationMs   int64   `json:"durationMs"`
	Outcome      string  `json:"outcome"`
	OutputTokens *int64  `json:"outputTokens,omitempty"`
	Check        *Check  `json:"check,omitempty"`
}
type Delta struct {
	AtMs int64  `json:"atMs"`
	Kind string `json:"kind"` // control, content or tool
}
type Check struct {
	PackageSHA256  string `json:"packageSha256"`
	CheckedSHA256  string `json:"checkedSha256"`
	FailedBefore   *bool  `json:"failedBefore"`
	PassedAfter    *bool  `json:"passedAfter"`
	RegressionFree *bool  `json:"regressionFree"`
}
type Result struct {
	ID       string `json:"id"`
	TTFTMs   *int64 `json:"ttftMs"`
	MaxGapMs *int64 `json:"maxGapMs"`
	Quality  string `json:"quality"`
}

var digest = regexp.MustCompile("^[a-f0-9]{64}$")

func (c *Check) verdict() string {
	if c == nil || !digest.MatchString(c.PackageSHA256) || c.PackageSHA256 != c.CheckedSHA256 ||
		c.FailedBefore == nil || !*c.FailedBefore || c.PassedAfter == nil || c.RegressionFree == nil {
		return "unknown"
	}
	if !*c.PassedAfter || !*c.RegressionFree {
		return "failed"
	}
	return "passed"
}

// Replay measures gaps between visible content chunks. It evaluates existing
// check receipts only and never executes model output or runs project code.
func (s *Store) Replay(ctx context.Context, t Trace) (Result, error) {
	r := Result{ID: t.ID, Quality: t.Check.verdict()}
	if !validID(t.ID) || !validMetric(&t.DurationMs) {
		return Result{}, ErrInvalid
	}
	var prev int64
	var visible *int64
	for _, d := range t.Deltas {
		if d.AtMs < prev || d.AtMs > t.DurationMs {
			return Result{}, ErrInvalid
		}
		prev = d.AtMs
		switch d.Kind {
		case "control", "tool":
			continue
		case "content":
			if visible == nil {
				r.TTFTMs = &d.AtMs
			} else {
				gap := d.AtMs - *visible
				if r.MaxGapMs == nil || *r.MaxGapMs < gap {
					r.MaxGapMs = &gap
				}
			}
			visible = &d.AtMs
		default:
			return Result{}, ErrInvalid
		}
	}
	key := "bench-" + t.ID
	request := Event{ID: key + "-request", RequestID: key, Model: t.Model, Harness: t.Harness, Origin: "benchmark", Kind: "request"}
	call := request
	call.ID = key + "-call"
	call.CallID = key
	call.Kind = "call"
	call.Outcome = t.Outcome
	call.TTFTMs = r.TTFTMs
	call.OutputTokens = t.OutputTokens
	batch := []Event{request, call}
	if t.Check != nil {
		q := request
		q.ID = key + "-quality"
		q.Kind = "quality"
		q.Outcome = r.Quality
		batch = append(batch, q)
	}
	return r, s.record(ctx, batch)
}
