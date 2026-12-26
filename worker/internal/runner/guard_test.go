package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
	"time"
)

func waitGuard(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("guard timeout")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func guardFixture(t *testing.T) (string, *Guard) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "workspace")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	g, err := NewGuard(root)
	if err != nil {
		t.Fatal(err)
	}
	return root, g
}

func TestGuardRejectsLostCommit(t *testing.T) {
	root, g := guardFixture(t)
	for _, phase := range []string{"before", "after"} {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		var writes int
		denied := errors.New("commit failed")
		ctx = WithProcessJournal(ctx, root, g, func(id int) error {
			writes++
			if id != Preparing || phase == "before" {
				return denied
			}
			return nil
		})
		_, err := run(ctx, root, root, []string{"/usr/bin/touch", "effect"}, nil, false)
		cancel()
		if !errors.Is(err, denied) || writes != map[string]int{"before": 1, "after": 2}[phase] {
			t.Fatal(err, writes)
		}
		if _, err := os.Stat(filepath.Join(root, "effect")); !os.IsNotExist(err) {
			t.Fatal("executed before commit")
		}
		if !g.Idle(root, Preparing) {
			t.Fatal("launcher still active")
		}
	}
	old := g.path(root) + ".old"
	if err := os.Rename(g.path(root), old); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(g.path(root), []byte(g.Token), 0600); err != nil {
		t.Fatal(err)
	}
	if g.Idle(root, Preparing) || g.Idle(root, 2147483647) {
		t.Fatal("replaced evidence trusted")
	}
	g.Remove(root)
	if _, err := os.Stat(g.path(root)); err != nil {
		t.Fatal("deleted replacement")
	}
}

// Kill a real supervising process while its launcher is blocked at the PGID
// commit. It must neither execute argv nor keep the pre-commit state busy.
func TestGuardCrashBeforePGID(t *testing.T) {
	if os.Args[len(os.Args)-1] == "guard-parent" {
		root, _ := os.Getwd()
		g, err := NewGuard(root)
		if err != nil {
			os.Exit(30)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		ctx = WithProcessJournal(ctx, root, g, func(id int) error {
			if id != Preparing {
				b, _ := json.Marshal(g)
				if os.WriteFile("waiting", b, 0600) != nil {
					os.Exit(31)
				}
				<-ctx.Done()
				return ctx.Err()
			}
			return nil
		})
		_, _ = run(ctx, root, root, []string{"/usr/bin/touch", "effect"}, nil, false)
		os.Exit(32)
	}
	root := filepath.Join(t.TempDir(), "workspace")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.CommandContext(t.Context(), self, "-test.run=^TestGuardCrashBeforePGID$", "--", "guard-parent")
	child.Dir = root
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if child.ProcessState == nil {
			child.Process.Kill()
			child.Wait()
		}
	}()
	var g Guard
	waitGuard(t, func() bool {
		data, err := os.ReadFile(filepath.Join(root, "waiting"))
		return err == nil && json.Unmarshal(data, &g) == nil
	})
	if g.Idle(root, Preparing) {
		t.Fatal("lost custody of waiting launcher")
	}
	if _, err := os.Stat(filepath.Join(root, "effect")); !os.IsNotExist(err) {
		t.Fatal("premature execution")
	}
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if child.Wait() == nil {
		t.Fatal("supervisor survived SIGKILL")
	}
	waitGuard(t, func() bool { return g.Idle(root, Preparing) })
	if _, err := os.Stat(filepath.Join(root, "effect")); !os.IsNotExist(err) {
		t.Fatal("orphan executed tool")
	}
}

func TestGuardDetached(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	switch os.Args[len(os.Args)-1] {
	case "detached-leader":
		// New session, unrelated process group and no inherited stdio.
		child := exec.Command(self, "-test.run=^TestGuardDetached$", "--", "detached-child")
		child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if runtime.GOOS != "linux" {
			child.ExtraFiles = []*os.File{os.NewFile(4, "inherited")}
		}
		if child.Start() != nil {
			os.Exit(33)
		}
		os.Exit(0)
	case "detached-child":
		if os.WriteFile("active", []byte("alive"), 0600) != nil {
			os.Exit(34)
		}
		for range 1200 {
			if _, err := os.Stat("release"); err == nil {
				os.Exit(0)
			}
			time.Sleep(10 * time.Millisecond)
		}
		os.Exit(35)
	}
	for _, action := range []string{"release", "cancel"} {
		if runtime.GOOS != "linux" && action == "cancel" {
			continue
		}
		t.Run(action, func(t *testing.T) {
			root, g := guardFixture(t)
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			started := make(chan int, 1)
			ctx = WithProcessJournal(ctx, root, g, func(pgid int) error {
				if pgid > 1 {
					started <- pgid
				}
				return nil
			})
			done := make(chan error, 1)
			go func() {
				_, err := run(ctx, root, root, []string{self, "-test.run=^TestGuardDetached$", "--", "detached-leader"}, nil, false)
				done <- err
			}()
			var pgid int
			select {
			case pgid = <-started:
			case <-ctx.Done():
				t.Fatal("leader not started")
			}
			waitGuard(t, func() bool { _, err := os.Stat(filepath.Join(root, "active")); return err == nil })
			if runtime.GOOS != "linux" {
				select {
				case err := <-done:
					if !errors.Is(err, errGuard) {
						t.Fatalf("expected live detached child: %v", err)
					}
				case <-time.After(4 * time.Second):
					t.Fatal("leader did not finish")
				}
				waitGuard(t, func() bool { return syscall.Kill(-pgid, 0) == syscall.ESRCH })
			}
			if g.Idle(root, 2147483647) || g.Idle(root, Preparing) {
				t.Fatal("detached child not accounted for")
			}
			if action == "cancel" {
				cancel()
			} else if err := os.WriteFile(filepath.Join(root, "release"), nil, 0600); err != nil {
				t.Fatal(err)
			}
			if runtime.GOOS == "linux" {
				select {
				case err := <-done:
					if err == nil {
						t.Fatal("outliving the tool accepted as success")
					}
				case <-time.After(4 * time.Second):
					t.Fatal("launcher did not finish")
				}
			}
			waitGuard(t, func() bool { return g.Idle(root, pgid) })
			if runtime.GOOS == "linux" {
				if err := os.Truncate(g.path(root), 0); err != nil {
					t.Fatal(err)
				}
				if g.Idle(root, pgid) {
					t.Fatal("missing descendant receipt accepted")
				}
			}
		})
	}
}
