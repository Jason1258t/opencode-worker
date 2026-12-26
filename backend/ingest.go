package backend

import (
	"context"
	"database/sql"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

func sendJSON(ctx context.Context, c *websocket.Conn, v object) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return c.Write(ctx, websocket.MessageText, encode(v))
}
func receiveJSON(ctx context.Context, c *websocket.Conn, model string) (object, error) {
	kind, b, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageText {
		return nil, invalid
	}
	return decode(b, model)
}
func first(ctx context.Context, c *websocket.Conn, model string) (object, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return receiveJSON(ctx, c, model)
}

func (s *Server) WorkerEvents() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /internal/worker/v1/events", s.socketHandler(s.ingest))
	return mux
}

type feed struct {
	id, key       string
	link          *link
	through, last uint64
	resync        bool
	staging       *worker
}

func (s *Server) openFeed(id string, o object, cancel context.CancelFunc) (*feed, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l := s.links[id]
	if l == nil || !l.online || o["workerId"] != id || o["epoch"] != l.epoch || o["connectionId"] != l.id {
		return nil, denied
	}
	f := &feed{id: id, key: uuid.NewString(), link: l}
	err := s.update(id, func(tx *sql.Tx, w *worker) error {
		f.through = w.Seq
		w.Events = w.Seq != 0
		w.changed("snapshot", id)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if l.cancelWS != nil {
		l.cancelWS()
	}
	l.cancelWS = cancel
	l.wsID = f.key
	return f, nil
}
func (s *Server) closeFeed(f *feed) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.links[f.id] != f.link || f.link.wsID != f.key {
		return
	}
	f.link.cancelWS = nil
	_ = s.update(f.id, func(tx *sql.Tx, w *worker) error {
		w.Events = false
		w.changed("snapshot", w.ID)
		return nil
	})
}

func (s *Server) ingest(w http.ResponseWriter, r *http.Request) {
	id := s.identity(r.TLS)
	if id == "" || r.Header.Get("Origin") != "" {
		fail(w, denied)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(8 << 20)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	o, err := first(ctx, c, "worker")
	if err != nil || o["type"] != "open" {
		return
	}
	f, err := s.openFeed(id, o, cancel)
	if err != nil {
		return
	}
	defer s.closeFeed(f)
	if sendJSON(ctx, c, object{"type": "resume", "after": decimal(f.through)}) != nil {
		return
	}
	pingDone := make(chan struct{})
	defer func() { cancel(); <-pingDone }()
	go func() {
		defer close(pingDone)
		ticker := time.NewTicker(time.Duration(s.cfg.HeartbeatSeconds) * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				ping, stop := context.WithTimeout(ctx, 3*time.Duration(s.cfg.HeartbeatSeconds)*time.Second)
				err := c.Ping(ping)
				stop()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		frame, err := receiveJSON(ctx, c, "worker")
		if err != nil {
			return
		}
		redact(frame)
		reply, err := s.accept(f, frame)
		if err != nil {
			return
		}
		if reply != nil && sendJSON(ctx, c, reply) != nil {
			return
		}
	}
}

func (s *Server) accept(f *feed, msg object) (object, error) {
	seq, err := strconv.ParseUint(field(msg, "seq"), 10, 64)
	if err != nil || seq == 0 {
		return nil, invalid
	}
	typ := field(msg, "type")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.links[f.id] != f.link || f.link.wsID != f.key {
		return nil, superseded
	}
	ack := func() object { return object{"type": "ack", "through": decimal(f.through)} }
	if seq <= f.through {
		return ack(), nil
	}
	if f.staging != nil && seq <= f.last {
		return nil, nil
	}
	gap := func(reason string) (object, error) {
		f.resync = true
		f.staging = nil
		err := s.update(f.id, func(tx *sql.Tx, w *worker) error { w.Events = false; w.changed("snapshot", w.ID); return nil })
		return object{"type": "resync", "reason": reason}, err
	}
	if f.staging == nil {
		// The sender may already have written the rest of the rejected batch.
		// Request one replacement snapshot and drain the old tail without ack.
		if f.resync && typ != "snapshot.begin" {
			return nil, nil
		}
		if !f.resync && seq != f.through+1 {
			return gap("gap")
		}
		if typ == "snapshot.begin" {
			f.staging = &worker{ID: f.id, Resources: map[string]map[string]object{}}
			f.last = seq
			return nil, nil
		}
		if f.through == 0 || typ == "snapshot.end" {
			return gap("missing_snapshot")
		}
	} else {
		if seq != f.last+1 || typ == "snapshot.begin" {
			return gap("gap")
		}
		f.last = seq
		if typ != "snapshot.end" {
			if err := f.staging.change(msg); err != nil {
				return gap("missing_snapshot")
			}
			return nil, nil
		}
	}
	err = s.update(f.id, func(tx *sql.Tx, w *worker) error {
		if w.Seq != f.through || w.Epoch != f.link.epoch {
			return superseded
		}
		if f.staging != nil {
			// A full snapshot replaces the projection, but IDs in the same
			// epoch still refer to the same attempts and their resources.
			for _, kind := range []string{"attempt", "report", "session"} {
				for id, next := range f.staging.Resources[kind] {
					if err := reconcile(kind, next, w.Resources[kind][id]); err != nil {
						return err
					}
				}
			}
			w.Resources = f.staging.Resources
			w.Events = true
			w.History = nil
			w.changed("reset", w.ID)
		} else if err := w.change(msg); err != nil {
			return err
		}
		w.Seq = seq
		return nil
	})
	if err == invalid {
		return gap("missing_snapshot")
	}
	if err != nil {
		return nil, err
	}
	f.through = seq
	f.staging = nil
	f.resync = false
	return ack(), nil
}

func (w *worker) change(msg object) error {
	typ := field(msg, "type")
	if typ == "session.line" {
		id := field(msg, "sessionId")
		session := w.Resources["session"][id]
		if session == nil {
			return invalid
		}
		line := msg["line"].(object)
		changed, err := mergeLine(session, line)
		if err != nil {
			return err
		}
		if changed {
			w.publish(event{Resource: "line", ID: id, Attempt: field(session, "attemptId"), Line: line})
		}
		return nil
	}
	var kind, id string
	var v object
	if typ == "remove" {
		kind = field(msg, "resource")
		id = field(msg, "id")
		if kind == "metrics" && id != "metrics" {
			return invalid
		}
		v = w.Resources[kind][id]
		delete(w.Resources[kind], id)
	} else {
		kind = strings.TrimSuffix(typ, ".upsert")
		v = msg["value"].(object)
		id = field(v, kind+"Id")
		switch kind {
		case "metrics":
			id = "metrics"
		case "module":
			id = field(v, "id")
		case "attempt":
			if v["workerId"] != w.ID {
				return invalid
			}
		case "session":
			lines := v["lines"].([]any)
			v["lines"] = []any{}
			for _, line := range lines {
				if _, err := mergeLine(v, line.(object)); err != nil {
					return err
				}
			}
		}
		if err := reconcile(kind, v, w.Resources[kind][id]); err != nil {
			return err
		}
		if w.Resources[kind] == nil {
			w.Resources[kind] = map[string]object{}
		}
		w.Resources[kind][id] = v
	}
	if kind == "metrics" || kind == "module" {
		w.changed("snapshot", w.ID)
		return nil
	}
	a := w.Resources["attempt"][field(v, "attemptId")]
	if kind == "attempt" {
		a = v
	}
	w.publish(event{Resource: kind, ID: id, Project: field(a, "projectId"), Task: field(a, "taskId"), Attempt: field(v, "attemptId")})
	return nil
}

func reconcile(kind string, next, old object) error {
	if old == nil {
		return nil
	}
	for _, k := range []string{"attemptId", "projectId", "taskId", "taskRevision", "generation"} {
		if old[k] != next[k] {
			return invalid
		}
	}
	if kind == "attempt" && old["status"] == "completed" && next["status"] != "completed" {
		return invalid
	}
	if kind == "session" {
		return retainNewer(next, old)
	}
	return nil
}

func retainNewer(next, old object) error {
	known := make(map[string]object)
	for _, raw := range old["lines"].([]any) {
		line := raw.(object)
		known[field(line, "eventId")] = line
	}
	lines := next["lines"].([]any)
	for i, raw := range lines {
		line := raw.(object)
		if previous := known[field(line, "eventId")]; previous != nil {
			if previous["position"] != line["position"] {
				return invalid
			}
			if compare(field(previous, "revision"), field(line, "revision")) >= 0 {
				lines[i] = previous
			}
		}
	}
	return nil
}

// Positions and revisions are positive decimal strings up to 20 digits.
func compare(a, b string) int {
	if len(a) != len(b) {
		return len(a) - len(b)
	}
	return strings.Compare(a, b)
}
func mergeLine(session, line object) (bool, error) {
	lines := session["lines"].([]any)
	pos := field(line, "position")
	for i, x := range lines {
		old := x.(object)
		if old["eventId"] == line["eventId"] {
			if old["position"] != pos {
				return false, invalid
			}
			if compare(field(line, "revision"), field(old, "revision")) <= 0 {
				return false, nil
			}
			lines[i] = line
			return true, nil
		}
		if old["position"] == pos {
			return false, invalid
		}
	}
	i, _ := slices.BinarySearchFunc(lines, pos, func(x any, k string) int { return compare(field(x.(object), "position"), k) })
	if i == 0 && len(lines) == 100 {
		session["truncated"] = true
		return false, nil
	}
	lines = slices.Insert(lines, i, any(line))
	if len(lines) > 100 {
		lines = lines[1:]
		session["truncated"] = true
	}
	session["lines"] = lines
	return true, nil
}
