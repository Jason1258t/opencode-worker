package dispatch

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	"forge.local/worker"
	"forge.local/worker/config"
	"forge.local/worker/delivery"
)

// Socket reads only the local Worker control protocol. The broker never sees
// the socket address, credentials, profile, or file contents.
type Socket struct{ Config config.Config }

func (s Socket) read(ctx context.Context, op, arg string, out any) error {
	dir := s.Config.Worker.DataDir
	path := filepath.Join(dir, "control.sock")
	if err := worker.Private(dir, os.ModeDir); err != nil {
		return err
	}
	if err := worker.Private(path, os.ModeSocket); err != nil {
		return err
	}
	d := net.Dialer{Timeout: 2 * time.Second}
	c, err := d.DialContext(ctx, "unix", path)
	if err != nil {
		return err
	}
	defer c.Close()
	until := time.Now().Add(8 * time.Second)
	if deadline, ok := ctx.Deadline(); ok && deadline.Before(until) {
		until = deadline
	}
	if err = c.SetDeadline(until); err != nil {
		return err
	}
	q := worker.Request{Version: 1, WorkerID: s.Config.Worker.ID, Op: op, Args: []string{arg}}
	if err = json.NewEncoder(c).Encode(q); err != nil {
		return err
	}
	var r struct {
		Version int
		OK      bool
		Data    json.RawMessage
	}
	if err = json.NewDecoder(io.LimitReader(c, 16<<20)).Decode(&r); err != nil {
		return err
	}
	if r.Version != 1 || !r.OK {
		return delivery.ErrDenied
	}
	return json.Unmarshal(r.Data, out)
}
func (s Socket) Pending(ctx context.Context, project string) ([]worker.DeliveryCandidate, error) {
	var items []worker.DeliveryCandidate
	err := s.read(ctx, "delivery pending", project, &items)
	return items, err
}
func (s Socket) Artifact(ctx context.Context, id string) (worker.File, error) {
	var f worker.File
	err := s.read(ctx, "artifact get", id, &f)
	return f, err
}
