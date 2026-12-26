package office

import (
	"context"
	"encoding/json"
	"time"
)

// Keep clients independent of the SQL engine. A replacement must commit an
// intent, its deduplication key and the transition in the same transaction.
type OrderService interface {
	Do(context.Context, string, Request) (Result, error)
}
type OrderReader interface {
	Dashboard(context.Context, string) ([]Order, error)
}

var _ OrderService = (*Store)(nil)
var _ OrderReader = (*Store)(nil)

// Recovery is a read-only inventory. A stale running order is not authority
// to launch a second process. Details remain subject to participant checks.
type Recovery struct {
	ID       string    `json:"id"`
	Kind     string    `json:"kind"`
	State    string    `json:"state"`
	Target   string    `json:"target"`
	Updated  time.Time `json:"updatedAt"`
	Deadline time.Time `json:"deadline"`
	Expired  bool      `json:"expired"`
	Next     string    `json:"next"`
}
type RecoveryPage struct {
	Items []Recovery `json:"items"`
	After string     `json:"after,omitempty"`
}

func (x *session) recovery(after string) (*RecoveryPage, error) {
	if x.member.Role != "supervisor" {
		return nil, ErrDenied
	}
	if after != "" && !idPattern.MatchString(after) {
		return nil, ErrInvalid
	}
	rows, e := x.Query(`select body from orders where project=? and id>? and json_extract(body,'$.state') in ('issued','running','unknown','submitted') order by id limit 201`, x.project, after)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	page := &RecoveryPage{Items: []Recovery{}}
	for rows.Next() {
		if len(page.Items) == 200 {
			page.After = page.Items[199].ID
			break
		}
		var data []byte
		if e = rows.Scan(&data); e != nil {
			return nil, e
		}
		var o Order
		if e = json.Unmarshal(data, &o); e != nil {
			return nil, e
		}
		if o.Project != x.project || len(o.History) == 0 || o.History[len(o.History)-1].State != o.State {
			return nil, ErrInvalid
		}
		r := Recovery{ID: o.ID, Kind: o.Kind, State: o.State, Target: o.Target, Updated: o.History[len(o.History)-1].At, Deadline: o.Deadline, Expired: !x.at.Before(o.Deadline)}
		switch o.State {
		case "issued":
			r.Next = "await_dispatch"
		case "running":
			r.Next = "check_owner"
		case "unknown":
			r.Next = "reconcile"
		case "submitted":
			r.Next = "await_review"
		}
		if r.Expired && o.State == "issued" {
			r.Next = "review_expiry"
		}
		people := x.cfg.Projects[x.project]
		if people[o.Sender] != o.SenderRole || people[o.Target] != o.TargetRole || !x.cfg.Policies[x.project].permits(o.Kind, o.Subject, o.Destination) {
			r.Next = "check_policy"
		}
		page.Items = append(page.Items, r)
	}
	return page, rows.Err()
}
