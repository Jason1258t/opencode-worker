// Package storage defines replaceable ports for history and private immutable files.
package storage

import (
	"context"
	"io"
	"time"
)

type Object struct {
	ProjectID, ArtifactID, SHA256 string
	SizeBytes                     int64
}
type BlobStore interface {
	PutIfAbsent(context.Context, Object, io.Reader) error
	Stat(ctx context.Context, projectID, artifactID string) (Object, error)
	Open(context.Context, Object) (io.ReadCloser, error)
}

type Event struct {
	ProjectID, WorkerID, AttemptID, EventID string
	At                                      time.Time
	Kind, Text                              string
}
type LogStorage interface {
	Append(context.Context, Event) error
	Read(ctx context.Context, projectID, attemptID, after string, limit int) ([]Event, string, error)
}

type Session struct {
	ProjectID, WorkerID, AttemptID, SessionID string
	HarnessRef                                string // private adapter reference, never sent to the browser
	Resumable                                 *bool
}
type Line struct {
	Event
	SessionID, Phase, Model, Agent string
	Position, Revision             uint64
	InputTokens, OutputTokens      *uint64
}
type SessionStorage interface {
	Register(context.Context, Session) error
	Upsert(context.Context, Line) error
	Tail(ctx context.Context, projectID, sessionID string, limit int) (Session, []Line, error)
}

type Receipt struct{ OperationID, Kind, Status, Evidence string }
type Report struct {
	ProjectID, AttemptID, ReportID, PackageID string
	Summary, Verification                     string
	Receipts                                  []Receipt
	Artifacts                                 []Object
}
type TaskReports interface {
	Save(context.Context, Report) error
	Get(ctx context.Context, projectID, reportID string) (Report, error)
}
