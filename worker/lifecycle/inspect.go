package lifecycle

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"forge.local/worker/config"
)

// IdleInspection is a point-in-time observation. A group owner must separately
// fence admission and keep other services stopped throughout a switch.
type IdleInspection struct {
	WorkerID string `json:"workerId"`
	Paused   bool   `json:"paused"`
	Pauses   int    `json:"pauses"`
	Stopped  bool   `json:"stopped"`
}

// InspectIdle never initializes missing files or starts the provisioner.
// A cold check requires the Worker's own lock and checks historical receipts.
// An observation while running may only be used to capture the pause baseline.
func InspectIdle(ctx context.Context, path string, observe bool) (IdleInspection, error) {
	var result IdleInspection
	if path == "" {
		return result, errors.New("explicit profile required")
	}
	c, err := config.Load(path)
	if err != nil {
		return result, err
	}
	if c.Tasks.Driver != "sqlite" || c.History.Driver != "sqlite" || c.Artifacts.Driver != "local" {
		return result, errors.New("group maintenance requires local storage")
	}
	if _, err = os.Lstat(filepath.Join(c.Worker.DataDir, "lifecycle")); !os.IsNotExist(err) {
		return result, errors.New("profile cannot have two maintenance owners")
	}
	if !observe {
		lock, err := lockProfile(c)
		if err != nil {
			return result, err
		}
		defer lock.Close()
		for _, path := range []string{c.Tasks.Path, c.History.Path, filepath.Join(c.Worker.DataDir, "state.db")} {
			if err = noSidecars(path); err != nil {
				return result, err
			}
			if err = integrity(ctx, path); err != nil {
				return result, err
			}
		}
	}
	state, err := idle(ctx, c)
	if err != nil {
		return result, err
	}
	if !observe {
		if root := os.Getenv("FS_PROJECTS_DIR"); root != "" {
			if _, _, err = c.Doctor(false); err != nil {
				return result, err
			}
			entries, err := os.ReadDir(root)
			if err != nil {
				return result, err
			}
			for _, entry := range entries {
				if entry.IsDir() {
					if _, err := c.Project(root, entry.Name()); err != nil {
						return result, err
					}
				}
			}
		}
		if err = state.deliveries(ctx, c); err != nil {
			return result, err
		}
	}
	return IdleInspection{c.Worker.ID, state.paused, state.pauses, !observe}, nil
}
