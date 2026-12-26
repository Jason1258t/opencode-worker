package office

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Note contains only the visible copy. The links between a published rule and
// its private sources stay on the restricted order.
type Note struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	Text      string `json:"text"`
	Evidence  string `json:"evidence"`
	Exception bool   `json:"exception,omitempty"`
	Created   string `json:"created"`
}

func (x *session) remember(r Request) error {
	if !x.cfg.Memory {
		return ErrDisabled
	}
	if r.Scope != "personal" && r.Scope != "department" && r.Scope != "project" {
		return ErrInvalid
	}
	if !validText(r.Text, 4096) || !refPattern.MatchString(r.Evidence) {
		return ErrInvalid
	}
	// Curators cannot silently widen visibility during a review.
	if x.member.Role == "curator" && r.Scope != "personal" {
		return ErrDenied
	}
	res, err := x.Exec(`insert into notes(project,id,author,department,role,scope,text,evidence,exception,created)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict(project,id) do nothing`, x.project, r.ID, x.actor, x.member.Department, x.member.Role, r.Scope, r.Text, r.Evidence, r.Exception, x.at.Format(time.RFC3339Nano))
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return ErrConflict
	}
	return nil
}

// Read only the source IDs explicitly delegated to the current curator.
// Read grants end on submission, expiry, cancellation or roster revocation.
func (x *session) reviewSources(o *Order) ([]Note, error) {
	members := x.cfg.Projects[x.project]
	if members[o.Sender] != o.SenderRole || members[o.Target] != o.TargetRole {
		return nil, ErrDenied
	}
	var notes []Note
	for _, id := range o.Sources {
		var n Note
		err := x.QueryRow(`select id,scope,text,evidence,exception,created from notes where project=$1 and id=$2
   and archived='' and scope!='instruction'`, x.project, id).Scan(&n.ID, &n.Scope, &n.Text, &n.Evidence, &n.Exception, &n.Created)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrConflict
		}
		if err != nil {
			return nil, err
		}
		notes = append(notes, n)
	}
	return notes, nil
}

func (x *session) search(r Request) ([]Note, error) {
	if !x.cfg.Memory {
		return nil, ErrDisabled
	}
	if len(r.Query) > 256 || r.Budget < 0 || r.Budget > 65536 {
		return nil, ErrInvalid
	}
	budget := r.Budget
	if budget == 0 {
		budget = 8192
	}
	var result []Note
	accept := func(n Note) {
		cost := len(n.Text) + len(n.ID) + len(n.Evidence) + len(n.Created) + len(n.Scope)
		if cost <= budget && strings.Contains(strings.ToLower(n.Text), strings.ToLower(r.Query)) {
			budget -= cost
			result = append(result, n)
		}
	}
	if r.ID != "" {
		// A delegation is never included in the normal index or in a vault.
		if r.Action != "search" {
			return nil, ErrDenied
		}
		o, err := x.get(r.ID)
		if err != nil {
			return nil, err
		}
		if o.Kind != "review" || o.Target != x.actor || o.State != "running" || !x.at.Before(o.Deadline) {
			return nil, ErrDenied
		}
		notes, err := x.reviewSources(o)
		if err != nil {
			return nil, err
		}
		for _, n := range notes {
			accept(n)
		}
		return result, nil
	}
	// No unscoped full-text lookup. Filter by ACL before matching or budgeting.
	rows, err := x.Query(`select id,scope,text,evidence,exception,created from notes
 where project=$1 and archived='' and (scope in ('project','instruction') or
 (scope='department' and department=$2) or
 (scope='personal' and department=$3 and role=$4 and author=$5))
 order by (scope='instruction') desc,rowid desc`, x.project, x.member.Department, x.member.Department, x.member.Role, x.actor)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n Note
		if err = rows.Scan(&n.ID, &n.Scope, &n.Text, &n.Evidence, &n.Exception, &n.Created); err != nil {
			return nil, err
		}
		accept(n)
	}
	return result, rows.Err()
}

func (x *session) activeRule(subject string) (string, error) {
	var id string
	err := x.QueryRow("select id from notes where project=$1 and scope='instruction' and archived='' and evidence=$2", x.project, "rule:"+subject).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}

func (x *session) publish(o *Order) error {
	if err := x.resource("instructions"); err != nil {
		return err
	}
	if !x.cfg.Memory {
		return ErrDisabled
	}
	notes, err := x.reviewSources(o)
	if err != nil {
		return err
	}
	current, err := x.activeRule(o.Subject)
	if err != nil {
		return err
	}
	if current != o.Previous {
		return ErrConflict
	}
	evidence := map[string]bool{}
	counts := map[string]int{}
	for _, n := range notes {
		evidence[n.Evidence] = true
		if !n.Exception {
			counts[n.Text]++
		}
	}
	if len(evidence) < 2 {
		return ErrConflict
	}
	// Each publication is a distinct immutable version. Only exactly repeated
	// notes are retired. Unique findings and exceptions remain visible.
	for _, n := range notes {
		if !n.Exception && counts[n.Text] >= 2 {
			if _, err = x.Exec("update notes set archived=$1 where project=$2 and id=$3", o.ID, x.project, n.ID); err != nil {
				return err
			}
		}
	}
	if current != "" {
		if _, err = x.Exec("update notes set archived=$1 where project=$2 and id=$3", o.ID, x.project, current); err != nil {
			return err
		}
	}
	last := o.History[len(o.History)-1]
	_, err = x.Exec(`insert into notes(project,id,author,department,role,scope,text,evidence,exception,created)
 values($1,$2,$3,$4,$5,'instruction',$6,$7,false,$8)`, x.project, "rule."+o.ID, x.actor, x.member.Department, x.member.Role, last.Text, "rule:"+o.Subject, x.at.Format(time.RFC3339Nano))
	return err
}

func (x *session) rollback(o *Order) error {
	if err := x.resource("instructions"); err != nil {
		return err
	}
	if !x.cfg.Memory {
		return ErrDisabled
	}
	active, err := x.activeRule(o.Subject)
	if err != nil {
		return err
	}
	if active != "rule."+o.ID {
		return ErrConflict
	}
	if _, err = x.Exec("update notes set archived='withdrawn.'||id where project=$1 and id=$2", x.project, active); err != nil {
		return err
	}
	_, err = x.Exec("update notes set archived='' where project=$1 and archived=$2", x.project, o.ID)
	return err
}

// Each export is a new, owner-managed snapshot. Never update an existing vault,
// traverse a user path, include review-only notes or resolve embedded links.
func (s *Store) workspace(project, actor string, m Member, export bool, notes []Note) (Result, error) {
	kind := "desks"
	if export {
		if !s.cfg.Obsidian {
			return Result{}, ErrDisabled
		}
		kind = "exports"
	}
	dir := s.dir
	for _, part := range []string{kind, project, m.Department, m.Role, actor} {
		dir = filepath.Join(dir, part)
		if err := privateDir(dir); err != nil {
			return Result{}, err
		}
	}
	if !export {
		return Result{Directory: dir}, nil
	}
	fresh, err := os.MkdirTemp(dir, "snapshot-")
	if err != nil {
		return Result{}, err
	}
	root, err := os.OpenRoot(fresh)
	if err != nil {
		return Result{}, err
	}
	defer root.Close()
	for _, n := range notes {
		// Restrict Markdown to a literal code block even with CRLF or raw HTML.
		literal := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(n.Text)
		body := fmt.Sprintf("# %s\n\n%s · %s · %s\n\n    %s\n", n.ID, n.Scope, n.Created, n.Evidence, strings.ReplaceAll(literal, "\n", "\n    "))
		f, err := root.OpenFile(n.ID+".md", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return Result{}, err
		}
		_, e := f.WriteString(body)
		if err = errors.Join(e, f.Close()); err != nil {
			return Result{}, err
		}
	}
	return Result{Directory: fresh}, nil
}
