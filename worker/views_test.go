package worker

import (
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
)

// Each hook runs on the reader's goroutine. It can hold a port call across
// multiple committed commands or force revision churn on every pass.
type viewStore struct {
	st.SessionStorage
	st.LogStorage
	st.TaskReports
	st.BlobStore
	before func(string)
}

func (s *viewStore) Tail(_ context.Context, project, id string, _ int) (st.Session, []st.Line, error) {
	s.before("tail")
	return st.Session{ProjectID: project, WorkerID: "home", AttemptID: "a", SessionID: id}, nil, nil
}
func (s *viewStore) Read(context.Context, string, string, string, int) ([]st.Event, string, error) {
	s.before("logs")
	return []st.Event{}, "", nil
}
func (s *viewStore) Get(_ context.Context, project, id string) (st.Report, error) {
	s.before("report")
	return st.Report{ProjectID: project, AttemptID: "a", ReportID: id, Artifacts: []st.Object{{ProjectID: project, ArtifactID: "file"}}}, nil
}
func (s *viewStore) Stat(_ context.Context, project, id string) (st.Object, error) {
	s.before("stat")
	return st.Object{ProjectID: project, ArtifactID: id}, nil
}
func (s *viewStore) Open(context.Context, st.Object) (io.ReadCloser, error) {
	s.before("open")
	return io.NopCloser(&viewReader{store: s, Reader: strings.NewReader("data")}), nil
}

type viewReader struct {
	store *viewStore
	*strings.Reader
}

func (r *viewReader) Read(b []byte) (int, error) {
	if r.Len() > 0 {
		r.store.before("download")
	}
	return r.Reader.Read(b)
}

func viewFixture(t *testing.T, s *viewStore) *Worker {
	t.Helper()
	w, err := Open(t.Context(), demoFixture(t, t.TempDir()), Ports{Logs: s, Sessions: s, Reports: s, Blobs: s})
	must(t, err)
	t.Cleanup(w.Close)
	w.durable.Attempts = []*attempt{
		{Claim: ts.Claim{Key: ts.Key{ProjectID: "p", TaskID: "task"}, WorkerID: "home", AttemptID: "a"}, Stage: "closed", Status: "completed", SessionID: "session", ReportID: "report"},
		{Claim: ts.Claim{Key: ts.Key{ProjectID: "p", TaskID: "other"}, WorkerID: "home", AttemptID: "b"}, Stage: "running", Status: "running"},
	}
	must(t, w.save())
	return w
}

func TestViewDoesNotBlockControl(t *testing.T) {
	for _, tc := range []struct{ op, arg, port string }{
		{"snapshot", "", "tail"},
		{"snapshot", "", "report"},
		{"snapshot", "", "stat"},
		{"session tail", "session", "tail"},
		{"report show", "report", "stat"},
		{"logs", "a", "logs"},
		{"artifact get", "file", "open"},
		{"artifact get", "file", "download"},
	} {
		t.Run(tc.op+"/"+tc.port, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			calls := 0
			s := &viewStore{before: func(port string) {
				if port == tc.port {
					calls++
					if calls == 1 {
						close(entered)
						<-release
					}
				}
			}}
			w := viewFixture(t, s)
			ctx := t.Context()
			read := make(chan error, 1)
			go func() {
				if tc.op == "snapshot" {
					frames, err := w.Snapshot(ctx)
					if err == nil {
						var current bool
						for _, frame := range frames {
							if frame.Type == "attempt.upsert" {
								a := frame.Value.(Object)
								if a["attemptId"] == "b" {
									current = a["status"] == "cancelled"
								}
							}
						}
						if !current {
							err = errors.New("returned an obsolete attempt")
						}
					}
					read <- err
					return
				}
				_, err := w.Local(ctx, Request{Version: 1, WorkerID: "home", Op: tc.op, Args: []string{tc.arg}})
				read <- err
			}()
			select {
			case <-entered:
			case err := <-read:
				t.Fatalf("read returned before port call: %v", err)
			case <-time.After(3 * time.Second):
				close(release)
				t.Fatal("port not reached")
			}
			control := make(chan error, 1)
			go func() {
				for _, cmd := range []Command{{ID: "pause", Actor: "local", Action: "pause"}, {ID: "cancel", Actor: "local", Action: "cancelAttempt", AttemptID: "b"}} {
					r, err := w.Apply(cmd, true, nil)
					if err != nil || r.Phase != "applied" || w.Lookup(cmd.ID).Phase != "applied" {
						control <- errors.New("command receipt missing")
						return
					}
				}
				w.mu.Lock()
				defer w.mu.Unlock()
				a := w.durable.Attempts[1]
				if !a.Cancel || !w.durable.Paused {
					control <- errors.New("command effect missing")
					return
				}
				a.Stage, a.Status = "closed", "cancelled"
				control <- w.save()
			}()
			var controlErr error
			select {
			case controlErr = <-control:
				close(release)
			case <-time.After(time.Second):
				close(release)
				<-read
				<-control
				t.Fatal("control blocked by read for 1s")
			}
			must(t, <-read)
			must(t, controlErr)
			if calls != 2 {
				t.Fatalf("expected one revision refresh, got %d port calls", calls)
			}
		})
	}
}

func TestViewRejectsUnstableRevision(t *testing.T) {
	s := &viewStore{}
	w := viewFixture(t, s)
	calls := 0
	s.before = func(port string) {
		if port == "tail" {
			calls++
			if !w.mu.TryLock() {
				t.Fatal("supervisor lock held during Tail")
			}
			w.revision++
			w.mu.Unlock()
		}
	}
	frames, err := w.Snapshot(t.Context())
	if !errors.Is(err, ts.ErrConflict) || frames != nil || calls != 2 {
		t.Fatalf("frames=%d calls=%d err=%v", len(frames), calls, err)
	}
}

func TestViewCancelledDuringStat(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s := &viewStore{before: func(port string) {
		if port == "stat" {
			cancel()
		}
	}}
	w := viewFixture(t, s)
	frames, err := w.Snapshot(ctx)
	if !errors.Is(err, context.Canceled) || frames != nil {
		t.Fatalf("frames=%d err=%v", len(frames), err)
	}
}

func TestViewDiscardsDownloadedFileAfterReportChange(t *testing.T) {
	s := &viewStore{}
	w := viewFixture(t, s)
	s.before = func(port string) {
		if port != "download" {
			return
		}
		if !w.mu.TryLock() {
			t.Fatal("supervisor lock held during file read")
		}
		defer w.mu.Unlock()
		w.durable.Attempts[0].ReportID = ""
		must(t, w.save())
	}
	file, err := w.Local(t.Context(), Request{Version: 1, WorkerID: "home", Op: "artifact get", Args: []string{"file"}})
	if !errors.Is(err, ts.ErrNotFound) || file != nil {
		t.Fatalf("returned file without report: %v", err)
	}
}
