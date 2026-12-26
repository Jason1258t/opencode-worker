package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	worker "forge.local/worker"
)

// Child process adapter exercises the same service transaction without
// touching a host manager, existing profile, daemon or unit registrations.
type childService struct {
	path, exe             string
	cmd                   *exec.Cmd
	image                 os.FileInfo
	starts, stops         int
	loseStop, unavailable bool
	failHealth            bool
}

func (c *childService) ID() string { return "temporary-worker" }
func (c *childService) PID(ctx context.Context, exe, path string) (int, error) {
	if c.unavailable {
		return 0, errors.New("manager disconnected")
	}
	if c.cmd == nil {
		return 0, nil
	}
	info, err := os.Stat(exe)
	if err != nil || !os.SameFile(info, c.image) || path != c.path {
		return 0, errors.New("wrong child")
	}
	return c.cmd.Process.Pid, nil
}
func (c *childService) Start(ctx context.Context) error {
	if c.cmd != nil {
		return errors.New("already running")
	}
	image, err := os.Stat(c.exe)
	if err != nil {
		return err
	}
	cmd := exec.Command(c.exe, "--config", c.path, "serve")
	cmd.Stderr = os.Stderr
	if err = cmd.Start(); err != nil {
		return err
	}
	c.image = image
	c.cmd = cmd
	c.starts++
	if c.failHealth && c.starts == 2 {
		// Halt the real new binary before it can reply on the control socket.
		if err = cmd.Process.Signal(syscall.SIGSTOP); err != nil {
			return err
		}
	}
	return nil
}
func (c *childService) Stop(ctx context.Context) error {
	if c.cmd == nil {
		return errors.New("already stopped")
	}
	c.stops++
	if c.failHealth && c.starts == 2 {
		c.cmd.Process.Kill()
		c.cmd.Wait()
	} else {
		if err := c.cmd.Process.Signal(syscall.SIGTERM); err != nil {
			return err
		}
		if err := c.cmd.Wait(); err != nil {
			return err
		}
	}
	c.cmd = nil
	if c.loseStop {
		c.loseStop = false
		c.unavailable = true
		return errors.New("lost stop acknowledgement")
	}
	return nil
}

func (c *childService) startWorker(t *testing.T, f *fixture) worker.State {
	t.Helper()
	ctx := t.Context()
	must(t, c.Start(ctx))
	t.Cleanup(func() {
		if c.cmd != nil {
			c.cmd.Process.Kill()
			c.cmd.Wait()
		}
	})
	m := maintenance{c: f.c}
	var err error
	for range 200 {
		var start worker.State
		start, err = m.state(ctx)
		if err == nil {
			return start
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal(err)
	return worker.State{}
}

func buildWorker(t *testing.T, flags string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), binaryName)
	cmd := exec.CommandContext(t.Context(), "go", "build", "-ldflags", flags, "-o", bin, "../cmd/forge-spirits")
	cmd.Env = append(os.Environ(), "GOPROXY=off", "GOTOOLCHAIN=local")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	data, err := os.ReadFile(bin)
	must(t, err)
	return string(data)
}

func TestManagedWorker(t *testing.T) {
	old := buildWorker(t, "")
	next := buildWorker(t, "-s -w")
	if old == next {
		t.Fatal("expected different Worker builds")
	}
	for _, scenario := range []string{"running", "paused", "health-failure", "recover-stop", "recover-stop-paused", "operator-pause", "active"} {
		t.Run(scenario, func(t *testing.T) {
			dir, err := os.MkdirTemp("/tmp", "fs-service-")
			must(t, err)
			t.Cleanup(func() { os.RemoveAll(dir) })
			paused := scenario == "paused" || scenario == "recover-stop-paused"
			f := setupIn(t, paused, dir)
			if scenario == "active" {
				t.Setenv("FS_PROJECTS_DIR", "")
				profile, err := os.ReadFile(f.path)
				must(t, err)
				must(t, os.WriteFile(filepath.Join(dir, "demo.yaml"), []byte("version: 1\ndurationMs: 30000\n"), 0600))
				const modules = "modules: [{id: demo, enabled: true, configFile: demo.yaml}]"
				must(t, os.WriteFile(f.path, []byte(strings.Replace(string(profile), "modules: []", modules, 1)), 0600))
			}
			first := f.ok("init", f.bundle("1.0.0", old))
			bundle := f.bundle("1.1.0", next)
			child := &childService{path: f.path, exe: first.Executable, failHealth: scenario == "health-failure", loseStop: scenario == "recover-stop" || scenario == "recover-stop-paused"}
			ctx := t.Context()
			start := child.startWorker(t, f)
			m := maintenance{c: f.c}
			wrong := maintenance{c: f.c, manager: child, observedPID: os.Getpid()}
			if _, err := wrong.state(ctx); err == nil {
				t.Fatal("accepted wrong socket owner")
			}
			if start.Paused != paused {
				t.Fatal(start)
			}
			if scenario == "running" {
				// A resolved operator pause before maintenance must not prevent resume.
				m.j.ID = "earlier"
				must(t, m.command(ctx, "pause", start.Epoch))
				must(t, m.command(ctx, "resume", start.Epoch))
			}
			if scenario == "operator-pause" {
				m.root = f.root
				m.j = Journal{
					ID: "updater", Profile: f.path, WorkerID: start.WorkerID, Manager: child.ID(),
					OldEpoch: start.Epoch, Before: f.current(), Original: first.Current,
				}
				must(t, m.save("pausing"))
				must(t, m.command(ctx, "pause", start.Epoch))
				var r worker.Result
				must(t, m.control(ctx, "pause", "new-operator-pause", nil, &r))
				got, err := Manage(ctx, f.path, child, "recover", "")
				if err == nil || got != m.j {
					t.Errorf("accepted superseded pause: %+v %v", got, err)
				}
				end, err := m.state(ctx)
				must(t, err)
				if !end.Paused || end.Epoch != start.Epoch || child.stops != 0 || f.current() != m.j.Before {
					t.Fatal("operator pause lost", end)
				}
				return
			}
			if scenario == "active" {
				run := func(args ...string) map[string]any {
					out, err := exec.CommandContext(ctx, first.Executable, append([]string{"--config", f.path, "--json"}, args...)...).CombinedOutput()
					if err != nil {
						t.Fatal(err, string(out))
					}
					var r struct{ Data map[string]any }
					must(t, json.Unmarshal(out, &r))
					return r.Data
				}
				run("project", "init", "p", "--root", dir)
				data := run("task", "create", "p", "--title", "busy")
				run("task", "queue", "p", data["taskId"].(string), "--revision", "1")
				busy := false
				for range 100 {
					s, err := m.state(ctx)
					must(t, err)
					if s.Reserved > 0 {
						busy = true
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if !busy {
					t.Fatal("no reservation before update")
				}
			}
			j, err := Manage(ctx, f.path, child, "update", bundle)
			switch scenario {
			case "active":
				if !errors.Is(err, ErrActive) || child.stops != 0 {
					t.Fatal(err, j)
				}
				s, err := m.state(ctx)
				must(t, err)
				if s.Paused || s.Epoch != start.Epoch {
					t.Fatal(s)
				}
				return
			case "health-failure":
				if err == nil || j.Phase != "rolled-back" || child.starts != 3 || child.stops != 2 || f.current() != j.Before {
					t.Fatal(err, j)
				}
			case "recover-stop", "recover-stop-paused":
				if err == nil || j.Phase != "stopping" {
					t.Fatal(err, j)
				}
				child.unavailable = false
				f.reject("apply", bundle, "unfinished")
				f.endedAttempt("finishing", "unknown")
				blocked, err := Manage(ctx, f.path, child, "recover", "")
				if !errors.Is(err, ErrActive) || blocked != j || f.current() != j.Before || child.starts != 1 || child.stops != 1 {
					t.Fatal("restarted before reconciliation", blocked, err)
				}
				f.endedAttempt("closed", "completed")
				j, err = Manage(ctx, f.path, child, "recover", "")
				must(t, err)
				if j.Phase != "rolled-back" || child.starts != 2 || child.stops != 1 || f.current() != j.Before {
					t.Fatal(j)
				}
			default:
				must(t, err)
				if j.Phase != "updated" || j.NewEpoch != j.FinalEpoch || child.starts != 2 || child.stops != 1 || f.current() != j.After {
					t.Fatal(j)
				}
			}
			end, err := m.state(ctx)
			must(t, err)
			if end.Epoch == start.Epoch || end.Epoch != j.FinalEpoch || end.Paused != paused {
				t.Fatal(end, j)
			}
			if j.Phase == "updated" {
				// Emulate a crash after returning to the original pause mode, before
				// recording the final receipt. Recovery must leave the new Worker alone.
				pending := j
				pending.Phase = "committing"
				pending.FinalEpoch = ""
				must(t, writeJSON(filepath.Join(f.root, "service.json"), pending))
			}
			again, err := Manage(ctx, f.path, child, "recover", "")
			must(t, err)
			if again != j {
				t.Fatal(again, j)
			}
		})
	}
}

func TestPendingDelivery(t *testing.T) {
	bin := buildWorker(t, "-s -w")
	for _, paused := range []bool{false, true} {
		for _, tc := range []struct{ stage, status string }{
			{"finishing", "delivering"}, {"finishing", "unknown"}, {"awaiting-receipt", "unknown"},
		} {
			t.Run(fmt.Sprintf("%s/%s/paused=%v", tc.stage, tc.status, paused), func(t *testing.T) {
				dir, err := os.MkdirTemp("/tmp", "fs-pending-")
				must(t, err)
				t.Cleanup(func() { os.RemoveAll(dir) })
				f := setupIn(t, paused, dir)
				first := f.ok("init", f.bundle("1.0.0", bin))
				before := f.current()
				bundle := f.bundle("1.1.0", bin)
				f.endedAttempt(tc.stage, tc.status)
				if _, err = f.run("apply", bundle); !errors.Is(err, ErrActive) || f.current() != before {
					t.Fatal("offline update", err)
				}

				ctx := t.Context()
				child := &childService{path: f.path, exe: first.Executable}
				start := child.startWorker(t, f)
				m := maintenance{c: f.c, root: f.root}
				if start.Paused != paused || start.Active != 0 || start.Reserved != 1 {
					t.Fatal(start)
				}
				j, err := Manage(ctx, f.path, child, "update", bundle)
				if !errors.Is(err, ErrActive) || j.Phase != "" || child.stops != 0 || f.current() != before {
					t.Fatal("live update", j, err)
				}

				// Recover an interrupted pause with the original service still live.
				m.j = Journal{
					ID: "lost-reply", Profile: f.path, WorkerID: start.WorkerID, Manager: child.ID(),
					OldEpoch: start.Epoch, Paused: paused, Before: before, Original: first.Current,
				}
				must(t, m.save("pausing"))
				if !paused {
					must(t, m.command(ctx, "pause", start.Epoch))
				}
				for range 2 {
					got, err := Manage(ctx, f.path, child, "recover", "")
					if !errors.Is(err, ErrActive) || got != m.j {
						t.Errorf("recovery bypassed reservation: %+v %v", got, err)
					}
					end, err := m.state(ctx)
					must(t, err)
					if !end.Paused || end.Epoch != start.Epoch || end.Reserved != 1 || child.stops != 0 || f.current() != before {
						t.Fatal("changed paused service", end)
					}
				}
			})
		}
	}
}

// A crash can also leave the candidate selected before start was recorded.
// Recovery must not even roll back the selector with unresolved work.
func TestPendingDeliveryBlocksRevert(t *testing.T) {
	for _, paused := range []bool{false, true} {
		t.Run(fmt.Sprintf("paused=%v", paused), func(t *testing.T) {
			f := setup(t, paused)
			first := f.ok("init", f.bundle("1.0.0", healthy))
			before := f.current()
			next := f.ok("apply", f.bundle("1.1.0", healthy+"# candidate"))
			child := &childService{path: f.path, exe: first.Executable}
			j := Journal{
				ID: "lost-switch", Profile: f.path, WorkerID: first.WorkerID, Manager: child.ID(), Phase: "stopping",
				Before: before, After: f.current(), Original: first.Current, Candidate: next.Current, Paused: paused,
			}
			w, err := worker.Open(t.Context(), f.c, worker.Ports{})
			must(t, err)
			_, j.OldEpoch, _ = w.Identity()
			if !paused {
				_, err = w.Apply(worker.Command{ID: j.ID + "-pause", Actor: "local", Action: "pause"}, true, nil)
			}
			w.Close()
			must(t, err)
			must(t, writeJSON(filepath.Join(f.root, "service.json"), j))
			f.endedAttempt("finishing", "unknown")
			for range 2 {
				got, err := Manage(t.Context(), f.path, child, "recover", "")
				if !errors.Is(err, ErrActive) || got.ID != j.ID || got.done() || f.current() != j.After || child.starts != 0 {
					t.Fatal("rolled back before reconciliation", got, err)
				}
			}
		})
	}
}
