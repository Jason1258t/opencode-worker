package lifecycle

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"syscall"

	worker "forge.local/worker"
	"forge.local/worker/config"
	_ "modernc.org/sqlite"
)

var ErrActive = errors.New("worker has active or unresolved attempts")

// The maintenance adapter follows Worker.Open and Supervisor.reserved.
// Never open Worker itself here. Opening it ticks the provisioner.
func lockProfile(c config.Config) (*os.File, error) {
	dir := c.Worker.DataDir
	if err := worker.Private(dir, os.ModeDir); err != nil {
		return nil, err
	}
	lock, err := openRegular(filepath.Join(dir, "worker.lock"))
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, worker.ErrBusy
	}
	return lock, nil
}

func idle(ctx context.Context, c config.Config) (bool, error) {
	path := filepath.Join(c.Worker.DataDir, "state.db")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false, errors.New("expected initialized state.db")
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro"}).String())
	if err != nil {
		return false, err
	}
	defer db.Close()
	var raw []byte
	if err = db.QueryRowContext(ctx, "SELECT data FROM checkpoint WHERE id=1").Scan(&raw); err != nil {
		return false, err
	}
	var cp struct {
		WorkerID, Authority string
		Paused              *bool
		Attempts            json.RawMessage
	}
	if err = json.Unmarshal(raw, &cp); err != nil || cp.WorkerID != c.Worker.ID || cp.Authority == "" || cp.Paused == nil || cp.Attempts == nil {
		return false, errors.New("missing or incompatible worker checkpoint")
	}
	var attempts []struct{ Stage string }
	if err = json.Unmarshal(cp.Attempts, &attempts); err != nil {
		return false, err
	}
	for _, a := range attempts {
		if a.Stage != "closed" && a.Stage != "absent" {
			return false, ErrActive
		}
	}
	return *cp.Paused, nil
}
