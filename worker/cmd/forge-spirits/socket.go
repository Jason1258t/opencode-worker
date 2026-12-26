package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	t "forge.local/contracts/taskservice/v1"
	fs "forge.local/worker"
	"forge.local/worker/config"
	"forge.local/worker/internal/bridge"
	"forge.local/worker/tasksqlite"
)

type problem struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}
type reply struct {
	Version   int             `json:"version"`
	OK        bool            `json:"ok"`
	Key       string          `json:"key,omitempty"`
	CommandID string          `json:"commandId,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
	Error     *problem        `json:"error,omitempty"`
}

func (r reply) exit() int {
	if r.OK {
		return 0
	}
	switch r.Error.Code {
	case "invalid_request", "invalid_dependency", "configuration":
		return 2
	case "unavailable":
		return 3
	case "forbidden":
		return 4
	case "revision_conflict", "idempotency_conflict", "state_conflict", "busy":
		return 5
	case "outcome_unknown":
		return 6
	}
	return 1
}
func response(q fs.Request, v any, e error) reply {
	r := reply{Version: 1, OK: e == nil, Key: q.Key}
	if q.Op == "pause" || q.Op == "resume" || q.Op == "attempt cancel" || q.Op == "stop" {
		r.CommandID = q.Key
	}
	if e == nil {
		r.Data, _ = json.Marshal(v)
		return r
	}
	p := &problem{Code: "internal", Message: "operation failed"}
	r.Error = p
	switch {
	case errors.Is(e, fs.ErrConfig):
		p.Code = "configuration"
		p.Message = e.Error()
	case errors.Is(e, fs.ErrInvalid), errors.Is(e, tasksqlite.ErrInvalid):
		p.Code = "invalid_request"
		p.Message = e.Error()
	case errors.Is(e, tasksqlite.ErrDependency):
		p.Code = "invalid_dependency"
		p.Message = "invalid task dependency"
	case errors.Is(e, fs.ErrForbidden), errors.Is(e, os.ErrPermission):
		p.Code = "forbidden"
		p.Message = "access denied or worker identity mismatch"
	case errors.Is(e, fs.ErrBusy):
		p.Code = "busy"
		p.Message = e.Error()
	case errors.Is(e, t.ErrUnavailable):
		p.Code = "unavailable"
		p.Message = "worker or task source unavailable, check forge-spirits serve"
		p.Retryable = true
	case errors.Is(e, t.ErrUnknown), errors.Is(e, context.DeadlineExceeded):
		p.Code = "outcome_unknown"
		p.Message = "unconfirmed, reconcile using the same key"
	default:
		for _, known := range []error{t.ErrNotFound, t.ErrState, t.ErrConflict, t.ErrKeyReuse} {
			if errors.Is(e, known) {
				p.Code = known.Error()
				p.Message = p.Code
			}
		}
	}
	return r
}
func socket(c config.Config) string { return filepath.Join(c.Worker.DataDir, "control.sock") }

func call(ctx context.Context, c config.Config, q fs.Request) reply {
	path := socket(c)
	for _, check := range []struct {
		path string
		kind os.FileMode
	}{{c.Worker.DataDir, os.ModeDir}, {path, os.ModeSocket}} {
		if e := fs.Private(check.path, check.kind); e != nil {
			if os.IsNotExist(e) {
				e = t.ErrUnavailable
			}
			return response(q, nil, e)
		}
	}
	d := net.Dialer{Timeout: 2 * time.Second}
	conn, e := d.DialContext(ctx, "unix", path)
	if e != nil {
		return response(q, nil, t.ErrUnavailable)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(8 * time.Second))
	var r reply
	if json.NewEncoder(conn).Encode(q) != nil || json.NewDecoder(io.LimitReader(conn, 16<<20)).Decode(&r) != nil || r.Version != 1 || (!r.OK && r.Error == nil) {
		if q.Key != "" {
			return response(q, nil, t.ErrUnknown)
		}
		return response(q, nil, t.ErrUnavailable)
	}
	return r
}
func serve(ctx context.Context, c config.Config) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	w, e := fs.Open(ctx, c, fs.Ports{})
	if e != nil {
		return e
	}
	defer w.Close()
	path := socket(c)
	if e = fs.Private(path, os.ModeSocket); e == nil {
		if e = os.Remove(path); e != nil {
			return e
		}
	} else if !os.IsNotExist(e) {
		return e
	}
	listener, e := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if e != nil {
		return e
	}
	defer listener.Close()
	if e = os.Chmod(path, 0600); e != nil {
		return e
	}
	var wg sync.WaitGroup
	runtimeDone := make(chan error, 1)
	wg.Go(func() { runtimeDone <- w.Run(ctx); cancel() })
	wg.Go(func() { <-ctx.Done(); listener.Close() })
	wg.Go(func() { bridge.Run(ctx, w) })
	for {
		conn, err := listener.AcceptUnix()
		if err != nil {
			if ctx.Err() == nil {
				e = err
			}
			break
		}
		wg.Go(func() {
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(6 * time.Second))
			var q fs.Request
			if json.NewDecoder(io.LimitReader(conn, 1<<20)).Decode(&q) != nil {
				return
			}
			op, done := context.WithTimeout(ctx, 5*time.Second)
			defer done()
			value, err := w.Local(op, q)
			json.NewEncoder(conn).Encode(response(q, value, err))
			if q.Op == "stop" && err == nil && value.(fs.Result).Intent.Epoch == w.Status().Epoch {
				cancel()
			}
		})
	}
	cancel()
	wg.Wait()
	return errors.Join(e, <-runtimeDone)
}
