package lifecycle

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	worker "forge.local/worker"
	"forge.local/worker/config"
)

// The candidate is the real Worker. Inject a bad migration after its socket
// is healthy, so a status-only updater would wrongly accept this release.
type migratedService struct {
	*childService
	c              config.Config
	candidateEpoch string
}

func (s *migratedService) Start(ctx context.Context) error {
	if err := s.childService.Start(ctx); err != nil || s.starts != 2 {
		return err
	}
	m := maintenance{c: s.c, exe: s.exe, manager: s, j: Journal{Profile: s.path}}
	state, err := m.healthy(ctx, "")
	if err != nil {
		return err
	}
	s.candidateEpoch = state.Epoch
	db, err := sql.Open("sqlite", s.c.History.Path)
	if err != nil {
		return err
	}
	defer db.Close()
	_, err = db.ExecContext(ctx, "ALTER TABLE reports RENAME TO incompatible_reports; PRAGMA user_version=9")
	return err
}

func TestRecoveryChain(t *testing.T) {
	if os.Getenv("FS_TEST_RECOVERY") != "1" {
		t.Skip("see integration/recovery for the local Git/JetStream drill")
	}
	t.Setenv("FS_PROJECTS_DIR", "")
	old, next := buildWorker(t, ""), buildWorker(t, "-s -w")
	if old == next {
		t.Fatal("expected distinct Worker builds")
	}
	for _, paused := range []bool{false, true} {
		t.Run(fmt.Sprintf("paused=%v", paused), func(t *testing.T) {
			ctx := t.Context()
			dir, err := os.MkdirTemp("/tmp", "fs-recovery-")
			must(t, err)
			t.Cleanup(func() { os.RemoveAll(dir) })
			dir, err = filepath.EvalSymlinks(dir)
			must(t, err)
			chain := func(phase string) {
				t.Helper()
				cmd := exec.CommandContext(ctx, "python3", "-I", "-B", "../../integration/recovery/chain.py", phase, dir, fmt.Sprint(paused))
				out, err := cmd.CombinedOutput()
				t.Log(string(out))
				must(t, err)
			}
			must(t, os.WriteFile(filepath.Join(dir, binaryName), []byte(old), 0500))
			chain("prepare")
			path := filepath.Join(dir, "site", "worker.yaml")
			c, err := config.Load(path)
			must(t, err)
			_, key, err := ed25519.GenerateKey(rand.Reader)
			must(t, err)
			f := &fixture{t, path, filepath.Join(c.Worker.DataDir, "lifecycle"), c, key}
			first := f.ok("init", f.bundle("1.0.0", old))
			child := &migratedService{childService: &childService{path: path, exe: first.Executable}, c: c}
			start := child.startWorker(t, f)
			j, err := Manage(ctx, path, child, "update", f.bundle("1.1.0", next))
			if err == nil || !strings.Contains(err.Error(), "mismatch for history.db") || j.Phase != "reverting" || child.cmd != nil || child.candidateEpoch == "" || f.current() != j.After {
				t.Fatal("candidate migration not blocked", j, err)
			}
			blocked, err := Manage(ctx, path, child, "recover", "")
			if err == nil || blocked != j || child.starts != 2 || child.cmd != nil || f.current() != j.After {
				t.Fatal("repeated recovery bypassed evidence check", blocked, err)
			}
			chain("offline")
			// A test-only repair of exactly the injected fault on an isolated
			// copy. No public API can authorize overwriting production state.
			m := maintenance{c: c, root: f.root, j: j}
			copyPath := filepath.Join(m.pointDir(), "history.db")
			var point restorePoint
			must(t, readJSON(filepath.Join(m.pointDir(), "point.json"), &point))
			sum, err := digestFile(copyPath, io.Discard)
			must(t, err)
			if point.Operation != j.ID || sum != point.SHA256["history.db"] {
				t.Fatal("bad recovery source")
			}
			must(t, integrity(ctx, copyPath))
			b, err := os.ReadFile(copyPath)
			must(t, err)
			must(t, os.Rename(c.History.Path, filepath.Join(dir, "failed-history.db")))
			must(t, os.WriteFile(c.History.Path, b, 0600))
			// Exercise the code backup, too. Missing old bytes cannot be
			// bypassed with another build or by trusting the version label.
			oldPath := filepath.Join(f.root, j.Before, binaryName)
			must(t, os.Rename(oldPath, filepath.Join(dir, "retired-worker")))
			if _, err = Manage(ctx, path, child, "recover", ""); err == nil || child.starts != 2 || f.current() != j.After {
				t.Fatal("missing old executable did not block recovery", err)
			}
			file, err := os.OpenFile(oldPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0500)
			must(t, err)
			must(t, errors.Join(j.Original.copyVerified(m.pointDir(), file), file.Close()))
			must(t, m.checkPoint(ctx))
			// A valid historical receipt is insufficient with the local
			// destination offline. Do not write, publish or recreate a ref.
			remote := filepath.Join(dir, "site", "remote.git")
			must(t, os.Rename(remote, remote+".offline"))
			if _, err = Manage(ctx, path, child, "recover", ""); !errors.Is(err, ErrActive) || child.starts != 2 || f.current() != j.After {
				t.Fatal("destination unavailable but restart allowed", err)
			}
			must(t, os.Rename(remote+".offline", remote))
			final, err := Manage(ctx, path, child, "recover", "")
			must(t, err)
			if final.Phase != "rolled-back" || f.current() != j.Before || child.starts != 3 || final.Paused != paused || final.FinalEpoch == start.Epoch || final.FinalEpoch == child.candidateEpoch {
				t.Fatal("unexpected restored generation", final)
			}
			chain("verify")
			again, err := Manage(ctx, path, child, "recover", "")
			must(t, err)
			if again != final || child.starts != 3 {
				t.Fatal("duplicate restart", again)
			}
			must(t, child.Stop(ctx))
			w, err := worker.Open(ctx, c, worker.Ports{})
			must(t, err)
			defer w.Close()
			for i, epoch := range []string{start.Epoch, child.candidateEpoch} {
				result, err := w.Apply(worker.Command{ID: fmt.Sprint("stale-", i), Actor: "local", Action: "resume", Epoch: epoch}, true, nil)
				must(t, err)
				if result.Reason != "stale_epoch" || w.Status().Paused != paused {
					t.Fatal("stale owner", result)
				}
			}
		})
	}
}

func TestRestorePointGuards(t *testing.T) {
	t.Setenv("FS_PROJECTS_DIR", "")
	for _, test := range []string{"sidecar", "corrupt", "foreign", "unknown", "external"} {
		t.Run(test, func(t *testing.T) {
			f := setup(t, true)
			first := f.ok("init", f.bundle("1.0.0", healthy))
			before := f.current()
			next := f.ok("apply", f.bundle("1.1.0", healthy+"# candidate"))
			after := f.current()
			f.ok("rollback", "1.1.0")
			m := maintenance{c: f.c, root: f.root, exe: first.Executable, manager: &childService{}, j: Journal{
				ID: "drill", Profile: f.path, Before: before, After: after, Original: first.Current, Candidate: next.Current, Paused: true,
			}}
			ctx := t.Context()
			switch test {
			case "sidecar":
				must(t, os.WriteFile(f.c.History.Path+"-wal", []byte("pending"), 0600))
			case "corrupt":
				must(t, os.WriteFile(f.c.History.Path, []byte("invalid SQLite"), 0600))
			case "foreign":
				must(t, m.snapshot(ctx))
				m.j.ID = "new-operation"
				if m.checkPoint(ctx) == nil {
					t.Fatal("accepted foreign operation")
				}
				m.j.ID = "drill"
				must(t, os.WriteFile(filepath.Join(m.pointDir(), "tasks.db"), []byte("corrupt"), 0600))
				if m.checkPoint(ctx) == nil {
					t.Fatal("accepted corrupt backup")
				}
				return
			case "unknown":
				f.endedAttempt("closed", "unknown")
			case "external":
				m.c.Tasks.Driver = "postgres"
			}
			err := m.selectStopped(ctx, before, after, next.Current)
			if err == nil || f.current() != before || test == "unknown" && !errors.Is(err, ErrActive) {
				t.Fatal("unsafe update", err)
			}
			m.j.Phase = "stopping"
			if err = m.selectStopped(ctx, before, before, first.Current); err == nil || f.current() != before {
				t.Fatal("unsafe restart after stop", err)
			}
		})
	}
}
