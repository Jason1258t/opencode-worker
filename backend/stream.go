package backend

import (
	"context"
	"net/http"
	"time"

	"github.com/coder/websocket"
)

type subscription struct {
	*request
	r     *http.Request
	c     *websocket.Conn
	scope object
	after string
}

func (q *request) stream(dst http.ResponseWriter, r *http.Request) {
	// Panel checked the exact configured Origin, including scheme and port,
	// before upgrade. A reverse proxy may rewrite Host.
	c, err := websocket.Accept(dst, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(4096)
	msg, err := first(q, c, "client")
	if err != nil {
		return
	}
	sub := &subscription{q, r, c, msg["scope"].(object), field(msg, "after")}
	q.Context = c.CloseRead(r.Context())
	q.Project = field(sub.scope, "projectId")
	q.Worker = field(sub.scope, "workerId")
	q.Session = field(sub.scope, "sessionId")
	if !sub.authorized() {
		sub.forbid()
		return
	}
	if q.Project != "" {
		sub.projectStream()
	} else {
		sub.workerStream()
	}
}

func (s *subscription) authorized() bool {
	if s.cfg.Authenticate(s.r) != s.actor || !s.allowed(s.Access) {
		return false
	}
	if s.Project != "" {
		return s.allowed(Access{Operation: "listTasks", Project: s.Project})
	}
	_, ok := s.cfg.Workers[s.Worker]
	return ok && s.allowed(Access{Operation: "getSnapshot", Worker: s.Worker}) && (s.Session == "" || s.allowed(Access{Operation: "getSession", Worker: s.Worker, Session: s.Session}))
}
func (s *subscription) forbid() { s.c.Close(websocket.StatusPolicyViolation, "forbidden") }
func (s *subscription) send(o object) bool {
	o["scope"] = s.scope
	return schemas["server"].Validate(o) == nil && sendJSON(s, s.c, o) == nil
}
func (s *subscription) reset(reason string) { s.send(object{"type": "reset", "reason": reason}) }
func (s *subscription) ready() bool         { return s.send(object{"type": "ready", "after": s.after}) }

func (s *subscription) projectStream() {
	ctx, stop := context.WithTimeout(s, 3*time.Second)
	id, err := s.catalog.AuthorityID(ctx)
	stop()
	if err != nil || id == "" {
		s.reset("gap")
		return
	}
	key := s.request.scope("project", id, s.Project)
	pos, err := s.resolve(key, s.after)
	if err != nil {
		s.reset("cursor_expired")
		return
	}
	sub, err := s.catalog.Watch(s, s.Project, pos)
	if err != nil {
		s.reset("cursor_expired")
		return
	}
	defer sub.Close()
	if !s.ready() {
		return
	}
	for {
		if !s.authorized() {
			s.forbid()
			return
		}
		ctx, cancel := context.WithTimeout(s, time.Second)
		change, err := sub.Next(ctx)
		cancel()
		if s.Err() != nil {
			return
		}
		if err == context.DeadlineExceeded {
			continue
		}
		if err != nil || change.ProjectID != s.Project || change.Cursor == pos {
			s.reset("gap")
			return
		}
		pos = change.Cursor
		if !s.authorized() {
			s.forbid()
			return
		}
		if !s.allowed(Access{Operation: "getTask", Project: s.Project, Task: change.TaskID}) {
			continue
		}
		cursor, err := s.cursor(key, pos)
		if err != nil {
			s.reset("gap")
			return
		}
		kind := "upsert"
		if change.Deleted {
			kind = "delete"
		}
		if !s.send(object{"type": "task.changed", "change": kind, "taskId": change.TaskID, "revision": decimal(change.Revision), "cursor": cursor}) {
			return
		}
	}
}

func (s *subscription) workerStream() {
	var key string
	var pos uint64
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	for {
		if !s.authorized() {
			s.forbid()
			return
		}
		w, err := load(s.db, s.Worker)
		if err != nil {
			s.reset("gap")
			return
		}
		if key != "" && key != s.streamScope(w) {
			s.reset("epoch_changed")
			return
		}
		var session object
		if s.Session != "" {
			if !s.authority(s, &w) {
				s.forbid()
				return
			}
			session, _, err = s.resource(w, "session", s.Session)
			if err != nil {
				s.forbid()
				return
			}
		}
		if key == "" {
			key = s.streamScope(w)
			v, err := s.resolve(key, s.after)
			if err != nil {
				s.reset("cursor_expired")
				return
			}
			pos = number(v)
			if !s.ready() {
				return
			}
		}
		if pos > w.Position || w.Position-pos > uint64(len(w.History)) {
			s.reset("cursor_expired")
			return
		}
		for _, e := range w.History[len(w.History)-int(w.Position-pos):] {
			pos++
			if e.Resource == "reset" {
				s.reset("gap")
				return
			}
			var out object
			if s.Session != "" {
				if e.Resource == "session" && e.ID == s.Session || e.Resource == "attempt" && e.ID == session["attemptId"] {
					s.reset("gap")
					return
				}
				if e.Resource != "line" || e.ID != s.Session {
					continue
				}
				if e.Attempt != session["attemptId"] {
					s.reset("gap")
					return
				}
				if _, _, err = s.resource(w, "session", s.Session); err != nil {
					s.forbid()
					return
				}
				out = object{"type": "session.line", "line": e.Line}
			} else {
				if !s.visible(w, e) {
					continue
				}
				out = object{"type": "worker.changed", "resource": e.Resource, "id": e.ID}
			}
			if !s.authorized() {
				s.forbid()
				return
			}
			out["cursor"], err = s.cursor(key, decimal(pos))
			if err != nil {
				s.reset("gap")
				return
			}
			if !s.send(out) {
				return
			}
		}
		select {
		case <-s.Done():
			return
		case <-ticker.C:
		}
	}
}
func (s *subscription) visible(w worker, e event) bool {
	switch e.Resource {
	case "snapshot":
		return true
	case "line":
		return false
	case "command":
		c, err := readCommand(s.db.QueryRow("SELECT body,target FROM commands WHERE worker=? AND id=?", w.ID, e.ID))
		return err == nil && s.commandAccess(c, "getCommand")
	}
	if !s.authority(s, &w) || e.Project == "" || !s.allowed(Access{Operation: "getTask", Project: e.Project, Task: e.Task}) {
		return false
	}
	a := Access{Operation: "getAttempt", Worker: w.ID, Project: e.Project, Task: e.Task, Attempt: e.Attempt}
	if !s.allowed(a) {
		return false
	}
	if e.Resource == "session" {
		a.Operation = "getSession"
		a.Session = e.ID
	}
	if e.Resource == "report" {
		a.Operation = "getReport"
		a.Report = e.ID
	}
	return s.allowed(a)
}
