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

type idleState struct {
	paused bool
	pauses int
}

func idle(ctx context.Context, c config.Config) (idleState, error) {
	path := filepath.Join(c.Worker.DataDir, "state.db")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return idleState{}, errors.New("expected initialized state.db")
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro"}).String())
	if err != nil {
		return idleState{}, err
	}
	defer db.Close()
	var raw []byte
	if err = db.QueryRowContext(ctx, "SELECT data FROM checkpoint WHERE id=1").Scan(&raw); err != nil {
		return idleState{}, err
	}
	var cp struct {
		WorkerID, Authority string
		Paused              *bool
		Attempts            json.RawMessage
		Commands            map[string]struct {
			Intent struct{ Action string }
			Phase  string
		}
	}
	if err = json.Unmarshal(raw, &cp); err != nil || cp.WorkerID != c.Worker.ID || cp.Authority == "" || cp.Paused == nil || cp.Attempts == nil {
		return idleState{}, errors.New("missing or incompatible worker checkpoint")
	}
	var attempts []struct{ Stage string }
	if err = json.Unmarshal(cp.Attempts, &attempts); err != nil {
		return idleState{}, err
	}
	for _, a := range attempts {
		if a.Stage != "closed" && a.Stage != "absent" {
			return idleState{}, ErrActive
		}
	}
	state := idleState{paused: *cp.Paused}
	for _, r := range cp.Commands {
		if r.Phase == "applied" && r.Intent.Action == "pause" {
			state.pauses++
		}
	}
	return state, nil
}
