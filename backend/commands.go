package backend

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"time"

	pb "forge.local/backend/internal/control"
	ts "forge.local/contracts/taskservice/v1"
	"github.com/google/uuid"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// Keep authorization context private, including after the attempt leaves the live projection.
type target struct{ Project, Task, Authority string }
type command struct {
	Target  target    `json:"-"`
	ID      string    `json:"commandId"`
	Worker  string    `json:"workerId"`
	Request object    `json:"request"`
	Status  string    `json:"status"`
	Expires time.Time `json:"expiresAt"`
	Updated time.Time `json:"updatedAt"`
	Reason  string    `json:"reasonCode,omitempty"`
}

func (c command) frame(actor string) *pb.BackendFrame {
	cmd := &pb.Command{ActorId: actor, CommandId: c.ID, ExpectedEpoch: field(c.Request, "expectedEpoch"), ExpiresAt: timestamppb.New(c.Expires)}
	if c.Request["action"] == "cancelAttempt" {
		cmd.Action = &pb.Command_CancelAttempt{CancelAttempt: &pb.CancelAttempt{AttemptId: field(c.Request, "attemptId")}}
	} else {
		cmd.Action = &pb.Command_SetPaused{SetPaused: &pb.SetPaused{Paused: c.Request["action"] == "pause"}}
	}
	return &pb.BackendFrame{Body: &pb.BackendFrame_Command{Command: cmd}}
}
func readCommand(row *sql.Row) (command, error) {
	var c command
	var b []byte
	var scope []byte
	if err := row.Scan(&b, &scope); err != nil {
		return c, err
	}
	if err := json.Unmarshal(scope, &c.Target); err != nil {
		return c, err
	}
	err := json.Unmarshal(b, &c)
	return c, err
}
func (q *request) commandAccess(c command, op string) bool {
	a := Access{Operation: op, Worker: c.Worker, Command: c.ID, Attempt: field(c.Request, "attemptId"), Action: field(c.Request, "action"), Project: c.Target.Project, Task: c.Target.Task}
	if !q.allowed(a) {
		return false
	}
	if a.Attempt == "" {
		return true
	}
	return c.Target.Authority != "" && c.Target.Authority == q.cfg.Workers[c.Worker].AuthorityID && q.allowed(Access{Operation: "getTask", Project: a.Project, Task: a.Task}) && q.allowed(Access{Operation: "getAttempt", Worker: a.Worker, Attempt: a.Attempt, Project: a.Project, Task: a.Task})
}
func (q *request) command() (any, error) {
	if _, ok := q.cfg.Workers[q.Worker]; !ok {
		return nil, ts.ErrNotFound
	}
	if q.Operation == "getCommand" {
		c, err := readCommand(q.db.QueryRow("SELECT body,target FROM commands WHERE worker=? AND id=?", q.Worker, q.Command))
		if err != nil {
			return nil, err
		}
		if !q.commandAccess(c, q.Operation) {
			return nil, denied
		}
		return c, nil
	}
	// Check the authority outside the write transaction.
	var authority string
	if q.Attempt != "" {
		var err error
		authority, err = q.catalog.AuthorityID(q)
		if err != nil || authority == "" {
			return nil, ts.ErrUnavailable
		}
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	l := q.links[q.Worker]
	var result command
	fresh := false
	err := q.update(q.Worker, func(tx *sql.Tx, w *worker) error {
		old, err := readCommand(tx.QueryRow("SELECT body,target FROM commands WHERE worker=? AND actor=? AND intent=?", q.Worker, q.actor, q.key))
		if err == nil {
			if !bytes.Equal(encode(old.Request), encode(q.body)) {
				return ts.ErrKeyReuse
			}
			if !q.commandAccess(old, q.Operation) {
				return denied
			}
			result = old
			return nil
		}
		if err != sql.ErrNoRows {
			return err
		}
		if l == nil || !l.online || !w.Control || len(l.out) == cap(l.out) {
			return ts.ErrUnavailable
		}
		if w.Epoch != q.body["expectedEpoch"] {
			return stale
		}
		if !slices.Contains(w.Capabilities, q.Action) {
			return denied
		}
		if q.Attempt != "" {
			if w.Authority != authority || q.cfg.Workers[w.ID].AuthorityID != authority {
				return denied
			}
			a := w.Resources["attempt"][q.Attempt]
			if a == nil {
				return ts.ErrNotFound
			}
			q.Project = field(a, "projectId")
			q.Task = field(a, "taskId")
			if !q.allowed(q.Access) || !q.canReadAttempt(a) {
				return denied
			}
		}
		now := time.Now().UTC()
		result = command{Target: target{q.Project, q.Task, authority}, ID: uuid.NewString(), Worker: w.ID, Request: q.body, Status: "pending", Updated: now, Expires: now.Add(30 * time.Second)}
		fresh = true
		w.changed("command", result.ID)
		_, err = tx.Exec("INSERT INTO commands VALUES (?,?,?,?,?,?,?)", result.ID, w.ID, q.actor, q.key, result.Status, encode(result), encode(result.Target))
		return err
	})
	if err != nil {
		return nil, err
	}
	if fresh {
		l.out <- result.frame(q.actor)
	}
	return result, nil
}

func (c command) unresolved() bool {
	return c.Status == "pending" || c.Status == "accepted" || c.Status == "unknown"
}
func (c command) save(tx *sql.Tx, w *worker) error {
	w.changed("command", c.ID)
	_, err := tx.Exec("UPDATE commands SET body=?,status=? WHERE id=?", encode(c), c.Status, c.ID)
	return err
}
func recordStatus(tx *sql.Tx, w *worker, r *pb.CommandStatus) error {
	if !r.RecordedAt.IsValid() || r.Phase < pb.Phase_PHASE_ACCEPTED || r.Phase > pb.Phase_PHASE_EXPIRED ||
		r.ReasonCode != "" && !idPattern.MatchString(r.ReasonCode) || r.Phase == pb.Phase_PHASE_APPLIED && !validState(r.ResultingState) {
		return badFrame
	}
	c, err := readCommand(tx.QueryRow("SELECT body,target FROM commands WHERE worker=? AND id=?", w.ID, r.CommandId))
	if err == sql.ErrNoRows {
		return badFrame
	}
	if err != nil {
		return err
	}
	if c.Request["expectedEpoch"] != r.CommandEpoch {
		// Lookup carries only the ID. A restarted Worker with no local record
		// can report only its current epoch. This is not evidence of an effect
		// or its absence. Keep the original intent unresolved and connected.
		if c.Status == "unknown" && r.CommandEpoch == w.Epoch && r.Phase == pb.Phase_PHASE_UNKNOWN && r.ReasonCode == "not_found" && r.ResultingState == nil {
			return nil
		}
		return badFrame
	}
	if !c.unresolved() {
		return nil
	}
	c.Status = strings.ToLower(strings.TrimPrefix(r.Phase.String(), "PHASE_"))
	c.Updated = time.Now().UTC()
	c.Reason = r.ReasonCode
	if r.Phase == pb.Phase_PHASE_APPLIED && w.Epoch == r.CommandEpoch {
		w.apply(r.ResultingState)
	}
	return c.save(tx, w)
}

func unresolved(db interface {
	Query(string, ...any) (*sql.Rows, error)
}, id string) ([]command, error) {
	rows, err := db.Query("SELECT body,target FROM commands WHERE worker=? AND status IN ('pending','accepted','unknown') ORDER BY rowid", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []command
	for rows.Next() {
		var b, scope []byte
		var c command
		if err := rows.Scan(&b, &scope); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(b, &c); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}
func markUnknown(tx *sql.Tx, w *worker) error {
	items, err := unresolved(tx, w.ID)
	if err != nil {
		return err
	}
	for _, c := range items {
		if c.Status == "unknown" {
			continue
		}
		c.Status = "unknown"
		c.Updated = time.Now().UTC()
		if err := c.save(tx, w); err != nil {
			return err
		}
	}
	return nil
}

// A missed response can also occur on a healthy control stream. Look up
// the original ID at most three times per connection, never replay the effect.
type lookupBudget struct {
	count int
	next  time.Time
}

func (s *Server) lookups(id string, l *link, seen map[string]lookupBudget) ([]*pb.BackendFrame, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.links[id] != l {
		return nil, superseded
	}
	cmds, err := unresolved(s.db, id)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	var out []*pb.BackendFrame
	var uncertain []command
	for _, c := range cmds {
		if c.Status != "unknown" && now.Sub(c.Updated) < 5*time.Second {
			continue
		}
		budget := seen[c.ID]
		if budget.count >= 3 || now.Before(budget.next) {
			continue
		}
		if c.Status != "unknown" {
			uncertain = append(uncertain, c)
		}
		budget.next = now.Add(5 * time.Second << budget.count)
		budget.count++
		seen[c.ID] = budget
		out = append(out, &pb.BackendFrame{Body: &pb.BackendFrame_Lookup{Lookup: &pb.Lookup{CommandId: c.ID}}})
		if len(out) == 128 {
			break
		}
	}
	if len(uncertain) > 0 {
		err = s.update(id, func(tx *sql.Tx, w *worker) error {
			for _, c := range uncertain {
				c.Status = "unknown"
				c.Updated = now.UTC()
				if err := c.save(tx, w); err != nil {
					return err
				}
			}
			return nil
		})
	}
	return out, err
}
