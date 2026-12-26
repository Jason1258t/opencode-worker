package lifecycle

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"syscall"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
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

type idleAttempt struct {
	Stage, Status   string
	UnknownDelivery bool
	Claim           ts.Claim
	Git             *struct {
		DeliveryID string
		Result     struct{ SHA256 string }
		Receipts   []st.Receipt
	}
}

type idleState struct {
	attempts []idleAttempt
	paused   bool
	pauses   int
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
	var attempts []idleAttempt
	if err = json.Unmarshal(cp.Attempts, &attempts); err != nil {
		return idleState{}, err
	}
	for _, a := range attempts {
		if (a.Stage != "closed" && a.Stage != "absent") || a.UnknownDelivery || a.Status == "unknown" || a.Status == "delivering" {
			return idleState{}, ErrActive
		}
	}
	state := idleState{paused: *cp.Paused, attempts: attempts}
	for _, r := range cp.Commands {
		if r.Phase == "applied" && r.Intent.Action == "pause" {
			state.pauses++
		}
	}
	return state, nil
}

// Check published results through the read-only delivery contract. An old
// report alone does not establish that the current destination agrees.
func (s idleState) deliveries(ctx context.Context, c config.Config) error {
	gates := make(map[string]worker.DeliveryGate)
	for _, a := range s.attempts {
		g := a.Git
		if g == nil || g.DeliveryID == "" || a.Status != "completed" && len(g.Receipts) == 0 {
			continue
		}
		project := a.Claim.ProjectID
		gate := gates[project]
		if gate == nil {
			profile, _, err := c.Doctor(false)
			if err == nil && profile.ProjectsDir != "" && profile.Delivery == nil {
				profile, err = c.Project(profile.ProjectsDir, project)
			}
			if err != nil || profile.Delivery == nil {
				return ErrActive
			}
			gate = profile.Delivery
			gates[project] = gate
		}
		if gate.Identity() != g.DeliveryID {
			return ErrActive
		}
		claim := a.Claim
		receipts, err := gate.Check(ctx, claim.ProjectID, claim.TaskID, claim.AttemptID, g.Result.SHA256)
		if err != nil || len(receipts) == 0 || !slices.Equal(receipts, g.Receipts) {
			return ErrActive
		}
	}
	return nil
}
