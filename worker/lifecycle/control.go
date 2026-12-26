package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	worker "forge.local/worker"
)

func (m *maintenance) control(ctx context.Context, op, key string, args []string, out any) error {
	path := filepath.Join(m.c.Worker.DataDir, "control.sock")
	if err := worker.Private(path, os.ModeSocket); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", path)
	if err != nil {
		return err
	}
	defer conn.Close()
	// Bind each live RPC to the process identified by the manager. A socket
	// replacement or restart must not redirect a pause or resume command.
	if m.manager != nil {
		raw, err := conn.(*net.UnixConn).SyscallConn()
		if err != nil {
			return err
		}
		var pid int
		var peerErr error
		if err = raw.Control(func(fd uintptr) { pid, peerErr = peerPID(int(fd)) }); err != nil {
			return err
		}
		if peerErr != nil || pid <= 0 || pid != m.observedPID {
			return errors.New("Worker control socket owner changed")
		}
	}
	deadline, _ := ctx.Deadline()
	if err = conn.SetDeadline(deadline); err != nil {
		return err
	}
	q := worker.Request{Version: 1, WorkerID: m.c.Worker.ID, Op: op, Key: key, Args: args}
	if err = json.NewEncoder(conn).Encode(q); err != nil {
		return err
	}
	var r struct {
		Version int
		OK      bool
		Data    json.RawMessage
	}
	if err = json.NewDecoder(io.LimitReader(conn, 1<<20)).Decode(&r); err != nil {
		return err
	}
	if r.Version != 1 || !r.OK {
		return errors.New("Worker rejected " + op)
	}
	return json.Unmarshal(r.Data, out)
}

func (m *maintenance) state(ctx context.Context) (worker.State, error) {
	var wire struct {
		worker.State
		Paused   *bool `json:"paused"`
		Active   *int  `json:"active"`
		Reserved *int  `json:"reserved"`
	}
	if err := m.control(ctx, "status", "", nil, &wire); err != nil {
		return worker.State{}, err
	}
	s := wire.State
	if wire.Paused == nil || wire.Active == nil || wire.Reserved == nil || s.WorkerID != m.c.Worker.ID || s.Epoch == "" || s.Revision == 0 || s.Reason == "task service unavailable" {
		return worker.State{}, errors.New("unhealthy or incomplete Worker status")
	}
	s.Paused, s.Active, s.Reserved = *wire.Paused, *wire.Active, *wire.Reserved
	return s, nil
}

func (m *maintenance) command(ctx context.Context, action, epoch string) error {
	key := m.j.ID + "-" + action
	var r worker.Result
	if err := m.control(ctx, action, key, nil, &r); err != nil {
		if err = m.control(ctx, "command show", "", []string{key}, &r); err != nil {
			return err
		}
	}
	if r.Intent.ID != key || r.Intent.Action != action || r.Intent.Epoch != epoch || r.Phase != "applied" {
		return errors.New("unconfirmed " + action)
	}
	return nil
}
