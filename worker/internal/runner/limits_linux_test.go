package runner

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Run only in a dedicated transient service. Never fill a host cgroup or disk.
func TestAttemptDelegation(t *testing.T) {
	if os.Getenv("FS_TEST_DELEGATION") != "1" {
		t.Skip("needs a delegated service")
	}
	limits := Limits{CPUPercent: 25, MemoryMiB: 64, Tasks: 24, FileMiB: 1, WorkspaceMiB: 2}
	if err := limits.Validate(); err != nil {
		t.Fatal(err)
	}
	start := func(command string) (string, context.CancelFunc, <-chan Result) {
		root, g := guardFixture(t)
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		ctx = WithProcessJournal(ctx, root, g, func(int) error { return nil })
		ch := make(chan Result, 1)
		go func() {
			ch <- RunLimited(ctx, root, &limits, func(ctx context.Context) Result {
				_, err := run(ctx, root, root, []string{"/bin/sh", "-eu", "-c", command}, nil, false)
				if err != nil {
					return Result{Reason: "command_failed"}
				}
				return Result{Reason: "passed"}
			})
		}()
		return root, cancel, ch
	}
	const proof = `
   dir=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
   case "$dir" in */attempt-*) ;; *) exit 20;; esac
   test "$(cat "$dir/memory.max")" = 67108864
   test "$(cat "$dir/memory.swap.max")" = 0
   test "$(cat "$dir/cpu.max")" = '25000 100000'
   test "$(cat "$dir/pids.max")" = 24
   echo "$dir" > proof
 `
	root, stop, first := start(proof + "exec sleep 30")
	defer stop()
	waitGuard(t, func() bool { _, err := os.Stat(filepath.Join(root, "proof")); return err == nil || len(first) != 0 })
	if len(first) > 0 {
		t.Fatal("first attempt did not start", <-first)
	}
	other, cancel, second := start(proof + "echo verified > result")
	defer cancel()
	if r := <-second; r.Reason != "passed" {
		t.Fatal("other project", r.Reason)
	}
	if len(first) != 0 {
		t.Fatal("unrelated attempt interrupted")
	}
	read := func(root string) string {
		b, err := os.ReadFile(filepath.Join(root, "proof"))
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(b))
	}
	if read(root) == read(other) {
		t.Fatal("shared group")
	}
	stop()
	if r := <-first; r.Reason == "passed" {
		t.Fatal("cancel ignored")
	}
	for _, path := range []string{read(root), read(other)} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("residual cgroup")
		}
	}
	if b, err := os.ReadFile(filepath.Join(other, "result")); err != nil || string(b) != "verified\n" {
		t.Fatal("other project damaged")
	}
	fileRoot, end, file := start("exec dd if=/dev/zero of=large bs=1048576 count=2")
	defer end()
	r := <-file
	if st, err := os.Stat(filepath.Join(fileRoot, "large")); err != nil || st.Size() != 1<<20 || r.Reason == "passed" {
		t.Fatal("file cap", r.Reason)
	}
	over, finish, total := start("for i in 1 2 3;do dd if=/dev/zero of=part$i bs=1048576 count=1;done;exec sleep 30")
	defer finish()
	select {
	case r := <-total:
		if r.Reason != "resource_limit" {
			t.Fatal("workspace not stopped", r.Reason)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("workspace stop deadline")
	}
	if _, err := os.Stat(filepath.Join(over, "part3")); err != nil {
		t.Fatal("failed work deleted")
	}
}
