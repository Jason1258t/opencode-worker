package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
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
	for _, scenario := range []string{"running", "paused", "health-failure", "recover-stop", "active"} {
		t.Run(scenario, func(t *testing.T) {
			dir, err := os.MkdirTemp("/tmp", "fs-service-")
			must(t, err)
			defer os.RemoveAll(dir)
			paused := scenario == "paused"
			f := setupIn(t, paused, dir)
			first := f.ok("init", f.bundle("1.0.0", old))
			bundle := f.bundle("1.1.0", next)
			child := &childService{path: f.path, exe: first.Executable, failHealth: scenario == "health-failure", loseStop: scenario == "recover-stop"}
			ctx := t.Context()
			must(t, child.Start(ctx))
			defer func() {
				if child.cmd != nil {
					child.cmd.Process.Kill()
					child.cmd.Wait()
				}
			}()
			m := maintenance{c: f.c}
			var start worker.State
			for range 200 {
				start, err = m.state(ctx)
				if err == nil {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
			must(t, err)
			wrong := maintenance{c: f.c, manager: child, observedPID: os.Getpid()}
			if _, err := wrong.state(ctx); err == nil {
				t.Fatal("accepted wrong socket owner")
			}
			if start.Paused != paused {
				t.Fatal(start)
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
				for range 100 {
					s, err := m.state(ctx)
					must(t, err)
					if s.Reserved > 0 {
						break
					}
					time.Sleep(10 * time.Millisecond)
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
			case "recover-stop":
				if err == nil || j.Phase != "stopping" {
					t.Fatal(err, j)
				}
				child.unavailable = false
				f.reject("apply", bundle, "unfinished")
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
