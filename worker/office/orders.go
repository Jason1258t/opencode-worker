package office

import (
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"time"
)

type Event struct {
	At       time.Time `json:"at"`
	Actor    string    `json:"actor"`
	State    string    `json:"state"`
	Text     string    `json:"text,omitempty"`
	Evidence string    `json:"evidence,omitempty"`
}

type Order struct {
	Project     string    `json:"project"`
	ID          string    `json:"id"`
	Kind        string    `json:"kind"`
	Sender      string    `json:"sender"`
	SenderRole  Member    `json:"senderRole"`
	Target      string    `json:"target"`
	TargetRole  Member    `json:"targetRole"`
	Destination string    `json:"destination,omitempty"`
	Verdict     string    `json:"verdict,omitempty"`
	Subject     string    `json:"subject"`
	Expected    string    `json:"expected"`
	Priority    int       `json:"priority"`
	Deadline    time.Time `json:"deadline"`
	Task        string    `json:"task,omitempty"`
	Attempt     string    `json:"attempt,omitempty"`
	Parent      string    `json:"parent,omitempty"`
	Sources     []string  `json:"sources,omitempty"`
	Previous    string    `json:"previous,omitempty"`
	State       string    `json:"state"`
	History     []Event   `json:"history"`
}

var digest = regexp.MustCompile(`^[a-f0-9]{64}$`)

func (x *session) participant(o *Order) bool {
	return (o.Sender == x.actor && o.SenderRole == x.member) || (o.Target == x.actor && o.TargetRole == x.member)
}

func (x *session) get(id string) (*Order, error) {
	var b []byte
	err := x.QueryRow("select body from orders where project=$1 and id=$2 and (sender=$3 or recipient=$4)", x.project, id, x.actor, x.actor).Scan(&b)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrDenied
	}
	if err != nil {
		return nil, err
	}
	var o Order
	if err = json.Unmarshal(b, &o); err != nil {
		return nil, err
	}
	if !x.participant(&o) {
		return nil, ErrDenied
	}
	return &o, nil
}

func (x *session) inbox() ([]Order, error) {
	rows, err := x.Query("select body from orders where project=$1 and recipient=$2 order by priority desc,rowid", x.project, x.actor)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []Order
	for rows.Next() {
		var b []byte
		if err = rows.Scan(&b); err != nil {
			return nil, err
		}
		var o Order
		if err = json.Unmarshal(b, &o); err != nil {
			return nil, err
		}
		if !x.participant(&o) {
			continue
		}
		switch o.State {
		case "issued", "running", "unknown":
			items = append(items, o)
		}
	}
	return items, rows.Err()
}

func (x *session) issue(r Request) (*Order, error) {
	target, ok := x.cfg.Projects[x.project][r.Target]
	if !ok || r.Target == x.actor {
		return nil, ErrDenied
	}
	if !r.Deadline.After(x.at) || r.Deadline.After(x.at.Add(30*24*time.Hour)) || r.Priority < 0 || r.Priority > 9 ||
		!refPattern.MatchString(r.Subject) || !validText(r.Expected, 1024) ||
		(r.Task != "" && !refPattern.MatchString(r.Task)) || (r.Attempt != "" && !refPattern.MatchString(r.Attempt)) ||
		(r.Kind != "delivery" && r.Destination != "") || (r.Kind != "review" && len(r.Sources) > 0) || (r.Kind != "delivery" && r.Parent != "") {
		return nil, ErrInvalid
	}
	var sender, receiver string
	switch r.Kind {
	case "research":
		sender, receiver = "staff", "staff" // Preserve peer-to-peer requests.
		if target.Role == "researcher" {
			receiver = "researcher"
		}
	case "documentation":
		sender, receiver = "supervisor", "staff"
	case "capability":
		sender, receiver = "contractor", "environment"
	case "acceptance":
		sender, receiver = "contractor", "acceptance"
	case "delivery":
		sender, receiver = "acceptance", "delivery"
	case "cleanup":
		sender, receiver = "supervisor", "maintenance"
	case "review":
		sender, receiver = "publisher", "curator"
	default:
		return nil, ErrInvalid
	}
	if x.member.Role != sender || target.Role != receiver || !x.cfg.Policies[x.project].permits(r.Kind, r.Subject, r.Destination) {
		return nil, ErrDenied
	}
	switch r.Kind {
	case "capability":
		if r.Attempt == "" {
			return nil, ErrInvalid
		}
	case "acceptance":
		if !digest.MatchString(r.Subject) || r.Attempt == "" {
			return nil, ErrInvalid
		}
	case "delivery":
		if !refPattern.MatchString(r.Destination) {
			return nil, ErrInvalid
		}
		parent, err := x.get(r.Parent)
		if err != nil {
			return nil, err
		}
		if parent.Kind != "acceptance" || parent.State != "approved" || parent.Verdict != "pass" || parent.Target != x.actor || parent.Subject != r.Subject ||
			parent.Attempt != r.Attempt || parent.Task != r.Task {
			return nil, ErrDenied
		}
		res, err := x.Exec("insert into deliveries values($1,$2,$3,$4) on conflict do nothing", x.project, r.Subject, r.Destination, r.ID)
		if err != nil {
			return nil, err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return nil, ErrConflict
		}
	case "review":
		if !x.cfg.Memory {
			return nil, ErrDisabled
		}
		if !idPattern.MatchString(r.Subject) || len(r.Sources) < 2 || len(r.Sources) > 32 {
			return nil, ErrInvalid
		}
		seen := map[string]bool{}
		for _, id := range r.Sources {
			if !idPattern.MatchString(id) || seen[id] {
				return nil, ErrInvalid
			}
			seen[id] = true
			var one int
			err := x.QueryRow("select 1 from notes where project=$1 and id=$2 and archived='' and scope!='instruction'", x.project, id).Scan(&one)
			if errors.Is(err, sql.ErrNoRows) {
				return nil, ErrDenied
			}
			if err != nil {
				return nil, err
			}
		}
	}
	o := &Order{Project: x.project, ID: r.ID, Kind: r.Kind, Sender: x.actor, SenderRole: x.member, Target: r.Target, TargetRole: target,
		Subject: r.Subject, Destination: r.Destination, Expected: r.Expected, Deadline: r.Deadline.UTC(), Priority: r.Priority, Attempt: r.Attempt, Task: r.Task, Parent: r.Parent,
		Sources: r.Sources, State: "issued", History: []Event{{At: x.at, Actor: x.actor, State: "issued"}}}
	if o.Kind == "review" {
		old, e := x.activeRule(o.Subject)
		if e != nil {
			return nil, e
		}
		o.Previous = old
	}
	b, err := json.Marshal(o)
	if err != nil {
		return nil, err
	}
	res, err := x.Exec("insert into orders values($1,$2,$3,$4,$5,$6) on conflict(project,id) do nothing", x.project, o.ID, x.actor, o.Target, o.Priority, string(b))
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return nil, ErrConflict
	}
	return o, nil
}

func (x *session) step(r Request) (*Order, error) {
	o, err := x.get(r.ID)
	if err != nil {
		return nil, err
	}
	sender := x.actor == o.Sender
	if r.Action == "start" && (x.cfg.Projects[x.project][o.Sender] != o.SenderRole || !x.cfg.Policies[x.project].permits(o.Kind, o.Subject, o.Destination)) {
		return nil, ErrDenied
	}
	if !x.at.Before(o.Deadline) && r.Action != "cancel" && r.Action != "unknown" && r.Action != "reconcile" && r.Action != "rollback" &&
		!(o.State == "submitted" && o.Kind != "review" && (r.Action == "reject" || r.Action == "approve" && o.Kind != "acceptance")) {
		return nil, ErrExpired
	}
	if len(r.Text) > 4096 || (r.Evidence != "" && !refPattern.MatchString(r.Evidence)) {
		return nil, ErrInvalid
	}
	switch r.Action {
	case "start", "submit", "unknown", "reconcile", "deny":
		if sender {
			return nil, ErrDenied
		}
	case "approve", "reject", "cancel", "rollback":
		if !sender {
			return nil, ErrDenied
		}
	default:
		return nil, ErrInvalid
	}
	var next string
	switch r.Action {
	case "start":
		if o.State != "issued" {
			return nil, ErrConflict
		}
		// Manual starts and dispatcher reservations share the same exclusion rule.
		if o.Kind == "cleanup" || o.Kind == "capability" {
			if e := x.resource(o.Kind + "/" + o.Subject); e != nil {
				return nil, e
			}
			var held bool
			err := x.QueryRow(`select exists(select 1 from orders where project=$1 and id<>$2
			 and (body->>'kind')=$3 and (body->>'subject')=$4
			 and (body->>'state') in ('running','unknown'))`,
				x.project, o.ID, o.Kind, o.Subject).Scan(&held)
			if err != nil {
				return nil, err
			}
			if held {
				return nil, ErrConflict
			}
		}
		next = "running"
	case "deny":
		if o.State != "issued" && o.State != "running" {
			return nil, ErrConflict
		}
		if !validText(r.Text, 4096) {
			return nil, ErrInvalid
		}
		next = "denied"
	case "unknown":
		if o.State != "running" || o.Kind == "review" {
			return nil, ErrConflict
		}
		if r.Evidence == "" {
			return nil, ErrInvalid
		}
		next = "unknown"
	case "submit", "reconcile":
		if (r.Action == "reconcile" && o.State != "unknown") || (r.Action == "submit" && o.State != "running") {
			return nil, ErrConflict
		}
		if r.Evidence == "" || !validText(r.Text, 4096) {
			return nil, ErrInvalid
		}
		if o.Kind == "acceptance" {
			if r.Verdict != "pass" && r.Verdict != "fail" {
				return nil, ErrInvalid
			}
			o.Verdict = r.Verdict
		}
		next = "submitted"
	case "approve":
		if o.State != "submitted" {
			return nil, ErrConflict
		}
		if o.Kind == "review" {
			if err := x.publish(o); err != nil {
				return nil, err
			}
		}
		next = "approved"
	case "reject":
		if o.State != "submitted" {
			return nil, ErrConflict
		}
		if !validText(r.Text, 4096) {
			return nil, ErrInvalid
		}
		next = "rejected"
	case "cancel":
		if o.State != "issued" && o.State != "running" && !(o.State == "submitted" && (o.Kind == "review" || o.Kind == "acceptance" && !x.at.Before(o.Deadline))) {
			return nil, ErrConflict
		}
		if !validText(r.Text, 4096) {
			return nil, ErrInvalid
		}
		next = "cancelled"
	case "rollback":
		if o.Kind != "review" || o.State != "approved" {
			return nil, ErrConflict
		}
		if !validText(r.Text, 4096) {
			return nil, ErrInvalid
		}
		if err := x.rollback(o); err != nil {
			return nil, err
		}
		next = "withdrawn"
	}
	o.State = next
	o.History = append(o.History, Event{At: x.at, Actor: x.actor, State: next, Evidence: r.Evidence, Text: r.Text})
	b, err := json.Marshal(o)
	if err != nil {
		return nil, err
	}
	_, err = x.Exec("update orders set body=$1 where project=$2 and id=$3", string(b), x.project, o.ID)
	return o, err
}
