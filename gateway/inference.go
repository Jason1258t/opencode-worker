package gateway

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"time"
)

const (
	inferenceDelay    = time.Minute
	maxInferenceDelay = 5 * time.Minute
)

// Inference is the last observed wire outcome for one harness. It says
// nothing about the quality of the answer or the completion of a task.
type Inference struct {
	Harness    string     `json:"harness"`
	Status     string     `json:"status"`
	Reason     string     `json:"reason,omitempty"`
	ObservedAt time.Time  `json:"observedAt"`
	RetryAfter *time.Time `json:"retryAfter"`
}

func (c Connection) target() []string {
	return []string{c.ID, c.Format, c.BaseURL, c.Model, c.KeyRef}
}

func (c Connection) fingerprint() [32]byte {
	b, _ := json.Marshal(c.target())
	return sha256.Sum256(b)
}

// Use only the provider's bounded delay, never the raw header. A malformed
// value or a past date uses the ordinary short exclusion window.
func retryDelay(now time.Time, header string) time.Duration {
	if seconds, err := strconv.ParseUint(header, 10, 64); err == nil && seconds > 0 {
		return time.Duration(min(seconds, uint64(maxInferenceDelay/time.Second))) * time.Second
	}
	if at, err := http.ParseTime(header); err == nil && at.After(now) {
		return min(at.Sub(now), maxInferenceDelay)
	}
	return inferenceDelay
}

// Capture the immutable, actual target before the next 429 candidate can
// replace it. No provider text, URL, credentials or retry header are retained.
func (o *Observation) complete(c Connection, retryHeader string) {
	o.revision = c.Revision
	o.target = c.fingerprint()
	o.observed = time.Now().UTC()
	o.delay = 0
	if o.HTTPStatus == http.StatusTooManyRequests && o.Outcome == "error" {
		o.reason = "http_429"
	}
	if o.Outcome == "success" {
		return
	}
	switch o.HTTPStatus {
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		o.delay = retryDelay(o.observed, retryHeader)
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusRequestTimeout:
		o.delay = inferenceDelay
	default:
		// Other 4xx responses (e.g. invalid input) are request-specific.
		if o.Outcome == "unknown" || o.HTTPStatus >= 500 || o.HTTPStatus < 400 {
			o.delay = inferenceDelay
		}
	}
}

// RecordInference consumes an observation from StartRoutes. It is independent
// of analytics. Never relabel a late result with a replacement connection.
func (l *Library) RecordInference(ctx context.Context, harness string, o Observation) error {
	if o.observed.IsZero() || o.revision <= 0 || !validOutcome(o.Outcome) {
		return ErrInvalid
	}
	tx, err := l.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var data []byte
	err = tx.QueryRowContext(ctx, "SELECT data FROM fs_connections WHERE id=? AND revision=? AND data IS NOT NULL", o.ConnectionID, o.revision).Scan(&data)
	if err == sql.ErrNoRows {
		return nil // obsolete launch
	}
	if err != nil {
		return err
	}
	c, err := decode(data)
	if err != nil || c.Revision != o.revision || c.fingerprint() != o.target || c.Model != o.Model || !slices.Contains(c.Harnesses, harness) {
		return ErrInvalid
	}
	res, err := tx.ExecContext(ctx, `
INSERT INTO fs_inference(id,harness,revision,target,observed,status,delay)
VALUES(?,?,?,?,?,?,?)
ON CONFLICT(id,harness) DO UPDATE SET
 revision=excluded.revision,target=excluded.target,observed=excluded.observed,status=excluded.status,delay=excluded.delay
WHERE revision<>excluded.revision OR target<>excluded.target OR observed<excluded.observed`,
		c.ID, harness, c.Revision, o.target[:], o.observed.UnixNano(), o.Outcome, int64(o.delay))
	if err != nil {
		return err
	}
	changed, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if changed != 0 {
		_, err = tx.ExecContext(ctx, "INSERT OR REPLACE INTO fs_inference_reason(id,harness,observed,reason) VALUES(?,?,?,?)",
			c.ID, harness, o.observed.UnixNano(), inferenceReason(o.Outcome, o.reason))
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Bound both writes and reads. An older client can update fs_inference
// without writing a reason, so the timestamp must match as well.
func inferenceReason(status, reason string) string {
	if status == "error" && reason == "http_429" ||
		status == "unknown" && (reason == "deadline_exceeded" || reason == "canceled") {
		return reason
	}
	return ""
}

func validOutcome(status string) bool {
	return status == "success" || status == "error" || status == "unknown"
}

// The matrix and selection share the same validation, including a hard
// bound on persisted delays and rejection of future timestamps.
func inferenceStatus(now time.Time, c Connection, harness, status string, observed, delay int64, target []byte) (Inference, bool) {
	at := time.Unix(0, observed).UTC()
	if observed <= 0 || at.After(now) || !validOutcome(status) || !slices.Contains(c.Harnesses, harness) ||
		len(target) != sha256.Size || [32]byte(target) != c.fingerprint() ||
		delay < 0 || delay > int64(maxInferenceDelay) || status == "success" && delay != 0 {
		return Inference{}, false
	}
	item := Inference{Harness: harness, Status: status, ObservedAt: at}
	if until := at.Add(time.Duration(delay)); now.Before(until) {
		item.RetryAfter = &until
	}
	return item, true
}
