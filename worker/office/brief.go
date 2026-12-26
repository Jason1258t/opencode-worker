package office

import (
	"embed"
	"encoding/json"
	"regexp"
	"strings"
	"time"
)

//go:embed skills/*/SKILL.md
var skills embed.FS

// Brief keeps trusted procedures separate from untrusted work descriptions.
// Memory, evidence and source IDs require explicit scoped queries.
type Brief struct {
	Member Member       `json:"member"`
	Skill  string       `json:"skill"`
	Work   []Assignment `json:"work"`
}

type Assignment struct {
	ID       string    `json:"id"`
	Kind     string    `json:"kind"`
	State    string    `json:"state"`
	Subject  string    `json:"subject"`
	Expected string    `json:"expected"`
	Deadline time.Time `json:"deadline"`
	Expired  bool      `json:"expired"`
}

func (x *session) brief() (*Brief, error) {
	data, err := skills.ReadFile("skills/" + x.member.Role + "/SKILL.md")
	if err != nil {
		return nil, ErrDenied
	}
	b := &Brief{Member: x.member, Skill: string(data), Work: []Assignment{}}
	rows, err := x.Query("select body from orders where project=$1 and (recipient=$2 or sender=$3) order by priority desc,rowid", x.project, x.actor, x.actor)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for len(b.Work) < 16 && rows.Next() {
		var data []byte
		if err = rows.Scan(&data); err != nil {
			return nil, err
		}
		var o Order
		if err = json.Unmarshal(data, &o); err != nil {
			return nil, err
		}
		if !x.participant(&o) {
			continue
		}
		if o.Target == x.actor {
			if o.State != "issued" && o.State != "running" && o.State != "unknown" {
				continue
			}
			if o.State != "unknown" && (x.cfg.Projects[x.project][o.Sender] != o.SenderRole || !x.cfg.Policies[x.project].permits(o.Kind, o.Subject, o.Destination)) {
				continue
			}
		} else if o.State != "submitted" {
			continue
		}
		b.Work = append(b.Work, Assignment{o.ID, o.Kind, o.State, o.Subject, o.Expected, o.Deadline, !x.at.Before(o.Deadline)})
	}
	return b, rows.Err()
}

// assignment rechecks the exact order rather than selecting from a possibly
// stale, paginated brief. No sender, evidence, log, private note or key is sent.
func (x *session) assignment(id string) (*Brief, error) {
	if !idPattern.MatchString(id) {
		return nil, ErrInvalid
	}
	o, err := x.get(id)
	if err != nil {
		return nil, err
	}
	if o.Target != x.actor || o.State != "running" || x.cfg.Projects[x.project][o.Sender] != o.SenderRole ||
		!x.cfg.Policies[x.project].permits(o.Kind, o.Subject, o.Destination) ||
		o.Kind == "review" && !x.cfg.Memory {
		return nil, ErrDenied
	}
	if !x.at.Before(o.Deadline) {
		return nil, ErrExpired
	}
	if sensitive.MatchString(o.ID + "\n" + o.Subject + "\n" + o.Expected) {
		return nil, ErrDenied
	}
	raw, err := skills.ReadFile("skills/" + x.member.Role + "/SKILL.md")
	if err != nil {
		return nil, ErrDenied
	}
	// Omit illustrative CLI requests and their unrelated fixture identifiers.
	procedure, _, _ := strings.Cut(string(raw), "\nПример")
	return &Brief{Member: x.member, Skill: procedure, Work: []Assignment{{
		ID: o.ID, Kind: o.Kind, State: o.State, Subject: o.Subject, Expected: o.Expected, Deadline: o.Deadline,
	}}}, nil
}

// Defense in depth for free text. Operators must still avoid submitting secrets.
var sensitive = regexp.MustCompile(`(?i)(-----BEGIN [^-]*PRIVATE KEY|\b(authorization|api[_-]?key|password|access[_-]?token|secret)\s*[:=]|bearer\s+|\b(sk-|ghp_|github_pat_)[a-z0-9_-]{10,}|env:[a-z_])`)
