package gateway

import (
	"context"
	"encoding/json"
	"time"
)

const catalogFreshness = time.Minute

// ModelMatrixItem describes one configured connection, not a successful inference.
type ModelMatrixItem struct {
	ConnectionID string      `json:"connectionId"`
	Model        string      `json:"model"`
	Harnesses    []string    `json:"harnesses"`
	Enabled      bool        `json:"enabled"`
	Status       string      `json:"status"`
	Detail       string      `json:"detail"`
	ObservedAt   *time.Time  `json:"observedAt"`
	Inference    []Inference `json:"inference,omitempty"`
}

// ModelMatrix reads a single SQLite snapshot. Never resolve credentials or
// probe a provider when a panel refreshes the matrix.
func (l *Library) ModelMatrix(ctx context.Context) ([]ModelMatrixItem, error) {
	rows, err := l.db.QueryContext(ctx, `
SELECT c.data, CAST(coalesce(h.observed, 0) AS INTEGER), h.result,
       coalesce(i.harness,''),coalesce(i.status,''),coalesce(i.observed,0),coalesce(i.delay,0),i.target,coalesce(r.reason,'')
FROM fs_connections c LEFT JOIN fs_health h ON h.id=c.id AND h.revision=c.revision
LEFT JOIN fs_inference i ON i.id=c.id AND i.revision=c.revision
LEFT JOIN fs_inference_reason r ON r.id=i.id AND r.harness=i.harness AND r.observed=i.observed
WHERE c.data IS NOT NULL ORDER BY c.id,i.harness`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []ModelMatrixItem{}
	now := time.Now()
	for rows.Next() {
		var data, result, target []byte
		var observed, atNS, delay int64
		var harness, outcome, reason string
		if err := rows.Scan(&data, &observed, &result, &harness, &outcome, &atNS, &delay, &target, &reason); err != nil {
			return nil, err
		}
		c, err := decode(data)
		if err != nil {
			return nil, err
		}
		if len(items) == 0 || items[len(items)-1].ConnectionID != c.ID {
			status, detail, at := catalogStatus(now, observed, result)
			if !c.Enabled {
				status, detail = "disabled", "disabled"
			}
			items = append(items, ModelMatrixItem{
				ConnectionID: c.ID, Model: c.Model, Harnesses: c.Harnesses, Enabled: c.Enabled,
				Status: status, Detail: detail, ObservedAt: at,
			})
		}
		if item, ok := inferenceStatus(now, c, harness, outcome, atNS, delay, target); ok {
			item.Reason = inferenceReason(outcome, reason)
			row := &items[len(items)-1]
			row.Inference = append(row.Inference, item)
		}
	}
	return items, rows.Err()
}

// Share the exclusion rule between the panel, explicit selection and pinned
// routes. Only known reason codes may cross the API boundary.
func catalogStatus(now time.Time, observed int64, data []byte) (string, string, *time.Time) {
	if observed == 0 && len(data) == 0 {
		return "unknown", "not_checked", nil
	}
	p, status, ok := decodeCatalog(data)
	if observed <= 0 || observed > now.Unix() || !ok {
		return "unknown", "invalid_observation", nil
	}
	at := time.Unix(observed, 0).UTC()
	if now.Sub(at) >= catalogFreshness {
		status = "stale"
	}
	return status, p.Detail, &at
}

// Accept only recognized catalog results, including when returning a receipt.
func decodeCatalog(data []byte) (Probe, string, bool) {
	var p Probe
	if json.Unmarshal(data, &p) != nil || p.LatencyMS < 0 || p.OK != (p.Detail == "model_listed") {
		return Probe{}, "", false
	}
	status := "unknown"
	switch p.Detail {
	case "model_listed":
		status = "listed"
	case "model_not_listed", "denied", "egress_denied", "rate_limited", "unreachable":
		status = "unavailable"
	case "catalog_unsupported", "catalog_error", "invalid_catalog", "missing_key_or_binding", "invalid_url":
		// Inconclusive catalog or local probe setup. The execution process
		// independently checks its own credential binding before dispatch.
	default:
		return Probe{}, "", false
	}
	return p, status, true
}
