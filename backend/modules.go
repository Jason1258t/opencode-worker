package backend

import (
	"context"
	"encoding/json"
	"errors"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/gateway"
	"io"
	"os"
)

// Modules are enabled explicitly. Authorize these operations as installation-wide
// administration, never by granting ordinary access to a project's tasks.
type Modules struct {
	Operations    func(context.Context) (any, error)
	Library       *gateway.Library
	AnalyticsFile string
}

func OpenConnections(path string) (*gateway.Library, error) { return gateway.Open(path) }
func (q *request) modules() (any, error) {
	m := q.cfg.Modules
	if q.Operation == "operationsSummary" {
		if m.Operations == nil {
			return nil, ts.ErrUnavailable
		}
		snapshot, err := m.Operations(q.Context)
		if err != nil {
			return nil, ts.ErrUnavailable
		}
		raw, err := json.Marshal(snapshot)
		if err != nil || len(raw) > 4<<20 {
			return nil, ts.ErrUnavailable
		}
		v, err := decode(raw, "OperationsSummary")
		if err != nil {
			return nil, ts.ErrUnavailable
		}
		if !q.allowed(Access{Operation: q.Operation, Project: field(v, "projectId")}) {
			return nil, denied
		}
		return v, nil
	}
	if q.Operation == "analyticsSummary" {
		if m.AnalyticsFile == "" {
			return nil, ts.ErrUnavailable
		}
		f, e := os.Open(m.AnalyticsFile)
		if e != nil {
			return nil, ts.ErrUnavailable
		}
		defer f.Close()
		b, e := io.ReadAll(io.LimitReader(f, (4<<20)+1))
		if e != nil || len(b) > 4<<20 {
			return nil, ts.ErrUnavailable
		}
		v, e := decode(b, "AnalyticsSummary")
		if e != nil {
			return nil, ts.ErrUnavailable
		}
		return v, nil
	}
	if m.Library == nil {
		return nil, ts.ErrUnavailable
	}
	var out any
	var err error
	switch q.Operation {
	case "listConnections":
		items, e := m.Library.List(q)
		err = e
		out = object{"items": items}
	case "testConnection":
		out, err = m.Library.Test(q, q.Connection, int64(q.body["revision"].(float64)))
	case "saveConnection", "deleteConnection":
		if q.rev > 9007199254740991 {
			return nil, invalid
		}
		in := gateway.Fields{Revision: int64(q.rev)}
		if q.Operation == "saveConnection" {
			if json.Unmarshal(encode(q.body), &in) != nil || in.Revision != int64(q.rev) {
				return nil, invalid
			}
		}
		out, err = m.Library.Change(q, q.actor, q.key, q.Connection, in, q.Operation == "deleteConnection")
	default:
		return nil, invalid
	}
	switch {
	case errors.Is(err, gateway.ErrConflict):
		return nil, ts.ErrConflict
	case errors.Is(err, gateway.ErrMissing):
		return nil, ts.ErrNotFound
	case errors.Is(err, gateway.ErrReuse):
		return nil, ts.ErrKeyReuse
	case errors.Is(err, gateway.ErrInvalid):
		return nil, invalid
	}
	return out, err
}
