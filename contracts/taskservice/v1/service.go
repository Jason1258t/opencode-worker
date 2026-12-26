// Package taskservice is the shared boundary for the panel backend and worker.
// Database types, provider credentials and execution details stay outside this package.
package taskservice

import (
	"context"
	"errors"
	"time"
)

var (
	ErrConflict          = errors.New("revision_conflict")
	ErrKeyReuse          = errors.New("idempotency_conflict")
	ErrState             = errors.New("state_conflict")
	ErrInvalidRequest    = errors.New("invalid_request")
	ErrInvalidDependency = errors.New("invalid_dependency")
	ErrNotFound          = errors.New("not_found")
	ErrExpired           = errors.New("cursor_expired")
	ErrUnavailable       = errors.New("unavailable")
	ErrUnknown           = errors.New("outcome_unknown")
)

type Key struct{ ProjectID, TaskID string }
type Fields struct {
	Title, Description  string
	Criteria, DependsOn []string
}
type Task struct {
	Key
	Fields               Fields
	Revision, Generation uint64
	Status               string
}

// PageToken is for paging a fixed snapshot. Cursor is for subscribing after it.
type Page struct {
	PageToken string
	Limit     int
}
type Project struct{ ProjectID, Name string }
type Projects struct {
	Items         []Project
	NextPageToken string
}
type Tasks struct {
	Items                 []Task
	NextPageToken, Cursor string
}
type Change struct {
	Key
	Revision uint64
	Cursor   string
	Deleted  bool
}
type Subscription interface {
	Next(context.Context) (Change, error)
	Close() error
}

// Write identifies an authenticated principal and one intent, including retries.
type Write struct{ ActorID, IdempotencyKey string }

type Catalog interface {
	// AuthorityID is a persistent identity of the canonical dataset, not the driver name.
	AuthorityID(context.Context) (string, error)
	Projects(context.Context, Page) (Projects, error)
	List(context.Context, string, Page) (Tasks, error)
	Get(context.Context, Key) (Task, error)
	Watch(ctx context.Context, projectID, after string) (Subscription, error)
}
type Editor interface {
	Create(context.Context, Write, string, Fields) (Task, error)
	Replace(context.Context, Write, Key, uint64, Fields) (Task, error)
	Delete(context.Context, Write, Key, uint64) error
	Enqueue(context.Context, Write, Key, uint64) (Task, error)
}

type Claim struct {
	Key
	Generation, ExpectedRevision uint64
	WorkerID, AttemptID          string
}

// Grant is private to the worker. A stale fence cannot complete another attempt.
type Grant struct {
	Claim
	Fence      string
	ValidUntil time.Time
}
type Outcome struct{ Status, ReportID string }
type Execution interface {
	Acquire(context.Context, Write, Claim) (Grant, error)
	Renew(context.Context, Write, Grant) (Grant, error)
	Finish(context.Context, Write, Grant, Outcome) (Task, error)
	Lookup(ctx context.Context, key Key, generation uint64, attemptID string) (Resolution, error)
}
type Resolution struct {
	Status  string
	Grant   *Grant
	Outcome *Outcome
}
type TaskService interface {
	Catalog
	Editor
	Execution
}
