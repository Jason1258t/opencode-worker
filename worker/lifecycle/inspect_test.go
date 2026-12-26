package lifecycle

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	worker "forge.local/worker"
)

func TestInspectIdle(t *testing.T) {
	t.Setenv("FS_PROJECTS_DIR", "")
	f := setup(t, true)
	ctx := t.Context()
	w, err := worker.Open(ctx, f.c, worker.Ports{})
	must(t, err)
	if _, err := InspectIdle(ctx, f.path, false); !errors.Is(err, worker.ErrBusy) {
		t.Fatalf("live Worker: %v", err)
	}
	live, err := InspectIdle(ctx, f.path, true)
	must(t, err)
	if live.Stopped || !live.Paused || live.Pauses != 1 {
		t.Fatal(live)
	}
	w.Close()
	state, err := InspectIdle(ctx, f.path, false)
	must(t, err)
	if !state.Stopped || state.WorkerID != f.c.Worker.ID || !state.Paused || state.Pauses != 1 {
		t.Fatal(state)
	}
	projects, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	must(t, os.Chmod(projects, 0700))
	t.Setenv("FS_PROJECTS_DIR", projects)
	_, err = InspectIdle(ctx, f.path, false)
	must(t, err)
	must(t, os.Mkdir(filepath.Join(projects, "incomplete"), 0700))
	if _, err := InspectIdle(ctx, f.path, false); err == nil {
		t.Fatal("incomplete project")
	}
	t.Setenv("FS_PROJECTS_DIR", "")
	f.endedAttempt("closed", "unknown")
	if _, err := InspectIdle(ctx, f.path, false); !errors.Is(err, ErrActive) {
		t.Fatal("unresolved effect", err)
	}
	must(t, os.Remove(filepath.Join(f.c.Worker.DataDir, "state.db")))
	if _, err := InspectIdle(ctx, f.path, false); err == nil {
		t.Fatal("missing state")
	}
}
