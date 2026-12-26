// Package demo implements only the panel roles of TaskService for local development.
package demo

import (
	"context"
	"encoding/json"
	"slices"
	"strconv"
	"strings"
	"sync"

	ts "forge.local/contracts/taskservice/v1"
	"github.com/google/uuid"
)

type intent struct {
	Method   string
	Key      ts.Key
	Revision uint64
	Fields   ts.Fields
}
type receipt struct {
	body   string
	result ts.Task
}
type snapshot struct {
	items  []ts.Task
	cursor string
}
type Tasks struct {
	mu        sync.Mutex
	authority string
	tasks     map[string]ts.Task
	receipts  map[ts.Write]receipt
	pages     map[string]snapshot
	changes   []ts.Change
	notify    chan struct{}
}

func NewTasks() *Tasks {
	return &Tasks{authority: uuid.NewString(), tasks: make(map[string]ts.Task), receipts: make(map[ts.Write]receipt), pages: make(map[string]snapshot), notify: make(chan struct{})}
}
func (m *Tasks) AuthorityID(context.Context) (string, error) { return m.authority, nil }
func (m *Tasks) Projects(_ context.Context, p ts.Page) (ts.Projects, error) {
	if p.PageToken != "" {
		return ts.Projects{}, ts.ErrExpired
	}
	return ts.Projects{Items: []ts.Project{{ProjectID: "site", Name: "Website"}}}, nil
}

func clone(t ts.Task) ts.Task {
	t.Fields.Criteria = slices.Clone(t.Fields.Criteria)
	t.Fields.DependsOn = slices.Clone(t.Fields.DependsOn)
	return t
}
func (m *Tasks) Get(_ context.Context, k ts.Key) (ts.Task, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.tasks[k.TaskID]
	if !ok || t.Key != k {
		return ts.Task{}, ts.ErrNotFound
	}
	return clone(t), nil
}
func (m *Tasks) List(_ context.Context, project string, p ts.Page) (ts.Tasks, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if project != "site" {
		return ts.Tasks{}, ts.ErrNotFound
	}
	s, ok := m.pages[p.PageToken]
	if p.PageToken == "" {
		s.cursor = strconv.Itoa(len(m.changes))
		for _, t := range m.tasks {
			s.items = append(s.items, t)
		}
		slices.SortFunc(s.items, func(a, b ts.Task) int { return strings.Compare(a.TaskID, b.TaskID) })
	} else if !ok {
		return ts.Tasks{}, ts.ErrExpired
	}
	if p.Limit <= 0 {
		p.Limit = 50
	}
	n := min(len(s.items), p.Limit)
	out := ts.Tasks{Cursor: s.cursor}
	for _, t := range s.items[:n] {
		out.Items = append(out.Items, clone(t))
	}
	if n < len(s.items) {
		if len(m.pages) >= 1024 {
			clear(m.pages)
		}
		out.NextPageToken = uuid.NewString()
		m.pages[out.NextPageToken] = snapshot{s.items[n:], s.cursor}
	}
	return out, nil
}

// All dependencies already stored form a DAG. Only a path back to the
// edited task could introduce a cycle.
func (m *Tasks) valid(t ts.Task) bool {
	seen := map[string]bool{}
	stack := slices.Clone(t.Fields.DependsOn)
	for len(stack) > 0 {
		i := len(stack) - 1
		id := stack[i]
		stack = stack[:i]
		if seen[id] {
			continue
		}
		dep, ok := m.tasks[id]
		if !ok || id == t.TaskID {
			return false
		}
		seen[id] = true
		stack = append(stack, dep.Fields.DependsOn...)
	}
	return true
}

var ErrDependency = ts.ErrInvalidDependency

func (m *Tasks) apply(w ts.Write, in intent) (ts.Task, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var zero ts.Task
	if in.Key.ProjectID != "site" {
		return zero, ts.ErrNotFound
	}
	body, _ := json.Marshal(in)
	if old, ok := m.receipts[w]; ok {
		if old.body != string(body) {
			return zero, ts.ErrKeyReuse
		}
		return clone(old.result), nil
	}
	t, ok := m.tasks[in.Key.TaskID]
	if in.Method == "create" {
		t = ts.Task{Key: ts.Key{ProjectID: "site", TaskID: uuid.NewString()}, Status: "pending"}
	} else {
		if !ok {
			return zero, ts.ErrNotFound
		}
		if t.Revision != in.Revision {
			return zero, ts.ErrConflict
		}
		if t.Status == "running" {
			return zero, ts.ErrState
		}
	}
	switch in.Method {
	case "delete":
		for _, other := range m.tasks {
			if slices.Contains(other.Fields.DependsOn, t.TaskID) {
				return zero, ErrDependency
			}
		}
	case "create", "replace":
		if strings.TrimSpace(in.Fields.Title) == "" {
			return zero, ts.ErrInvalidRequest
		}
		for _, c := range in.Fields.Criteria {
			if strings.TrimSpace(c) == "" {
				return zero, ts.ErrInvalidRequest
			}
		}
		t.Fields = in.Fields
		if !m.valid(t) {
			return zero, ErrDependency
		}
		if t.Status == "queued" && !m.ready(t) {
			t.Status = "blocked"
		}
	case "queue":
		if t.Status != "pending" && t.Status != "failed" {
			return zero, ts.ErrState
		}
		t.Generation++
		t.Status = "queued"
		if !m.ready(t) {
			t.Status = "blocked"
		}
	}
	t = clone(t)
	t.Revision++
	deleted := in.Method == "delete"
	if deleted {
		delete(m.tasks, t.TaskID)
	} else {
		m.tasks[t.TaskID] = t
	}
	m.receipts[w] = receipt{string(body), t}
	m.changes = append(m.changes, ts.Change{Key: t.Key, Revision: t.Revision, Deleted: deleted, Cursor: strconv.Itoa(len(m.changes) + 1)})
	close(m.notify)
	m.notify = make(chan struct{})
	return clone(t), nil
}
func (m *Tasks) ready(t ts.Task) bool {
	for _, id := range t.Fields.DependsOn {
		if m.tasks[id].Status != "done" {
			return false
		}
	}
	return true
}
func (m *Tasks) Create(_ context.Context, w ts.Write, p string, f ts.Fields) (ts.Task, error) {
	return m.apply(w, intent{Method: "create", Key: ts.Key{ProjectID: p}, Fields: f})
}
func (m *Tasks) Replace(_ context.Context, w ts.Write, k ts.Key, r uint64, f ts.Fields) (ts.Task, error) {
	return m.apply(w, intent{"replace", k, r, f})
}
func (m *Tasks) Delete(_ context.Context, w ts.Write, k ts.Key, r uint64) error {
	_, err := m.apply(w, intent{Method: "delete", Key: k, Revision: r})
	return err
}
func (m *Tasks) Enqueue(_ context.Context, w ts.Write, k ts.Key, r uint64) (ts.Task, error) {
	return m.apply(w, intent{Method: "queue", Key: k, Revision: r})
}

type subscription struct {
	m      *Tasks
	offset int
	done   chan struct{}
	once   sync.Once
}

func (m *Tasks) Watch(_ context.Context, p, after string) (ts.Subscription, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n, err := strconv.Atoi(after)
	if p != "site" || err != nil || n < 0 || n > len(m.changes) {
		return nil, ts.ErrExpired
	}
	return &subscription{m: m, offset: n, done: make(chan struct{})}, nil
}
func (s *subscription) Close() error { s.once.Do(func() { close(s.done) }); return nil }
func (s *subscription) Next(ctx context.Context) (ts.Change, error) {
	for {
		s.m.mu.Lock()
		if s.offset < len(s.m.changes) {
			c := s.m.changes[s.offset]
			s.offset++
			s.m.mu.Unlock()
			return c, nil
		}
		wait := s.m.notify
		s.m.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return ts.Change{}, ctx.Err()
		case <-s.done:
			return ts.Change{}, context.Canceled
		}
	}
}
