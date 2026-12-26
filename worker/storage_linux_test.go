package worker

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"golang.org/x/sys/unix"
)

// Only run on the private mount created by test-storage-linux.sh. Check the
// mount and cap the write even if the command is invoked by hand.
func TestIsolatedFullVolume(t *testing.T) {
	root := os.Getenv("FS_TEST_STORAGE_TMPFS")
	if root == "" {
		t.Skip("use test-storage-linux.sh on Linux")
	}
	resolved, e := filepath.EvalSymlinks(root)
	must(t, e)
	var st unix.Statfs_t
	var self, parent unix.Stat_t
	must(t, unix.Stat(root, &self))
	must(t, unix.Stat(filepath.Dir(root), &parent))
	must(t, unix.Statfs(root, &st))
	entries, e := os.ReadDir(root)
	must(t, e)
	if root != resolved || !filepath.IsAbs(root) || self.Dev == parent.Dev || self.Mode&0777 != 0700 || self.Uid != uint32(os.Geteuid()) ||
		st.Type != unix.TMPFS_MAGIC || st.Bsize <= 0 || st.Blocks != (8<<20)/uint64(st.Bsize) || len(entries) != 0 {
		t.Fatal("need a fresh private 8 MiB tmpfs")
	}
	for _, op := range []string{"pause", "attempt cancel"} {
		t.Run(op, func(t *testing.T) {
			f, _ := queuedDelivery(t)
			f.cfg.Worker.DataDir = filepath.Join(root, op)
			a := f.open(t, nil)
			w := f.w
			id := a.Claim.AttemptID
			_, e := w.Apply(Command{ID: "previous", Actor: "local", Action: "resume"}, true, nil)
			must(t, e)
			// Let the runner finish writing its workspace without advancing
			// the supervisor. The interrupted attempt still owns this result.
			job := w.supervisor.jobs[id]
			select {
			case result := <-job.done:
				job.done <- result
				if result.Reason != "passed" {
					t.Fatal(result.Reason)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("runner stuck")
			}
			file, e := os.CreateTemp(root, "pressure")
			must(t, e)
			defer file.Close()
			var space unix.Statfs_t
			must(t, unix.Fstatfs(int(file.Fd()), &space))
			if space.Type != unix.TMPFS_MAGIC || space.Bsize != st.Bsize || space.Bavail == 0 || space.Bavail > st.Blocks {
				t.Fatal("unexpected tmpfs capacity")
			}
			n := int64(space.Bavail) * space.Bsize
			must(t, unix.Fallocate(int(file.Fd()), 0, 0, n))
			if _, e = file.WriteAt([]byte{1}, n); !errors.Is(e, unix.ENOSPC) {
				t.Fatalf("no ENOSPC: %v", e)
			}
			q := Request{Version: 1, WorkerID: f.cfg.Worker.ID, Key: "operation", Op: op, Args: []string{id}}
			start := time.Now()
			_, e = w.Local(t.Context(), q)
			elapsed := time.Since(start)
			t.Logf("ENOSPC %s: %v in %s", op, e, elapsed)
			if !errors.Is(e, ts.ErrUnknown) || elapsed >= 3*time.Second || w.fault == nil || w.Lookup(q.Key).Phase != "unknown" || a.Cancel || w.Status().Paused {
				t.Fatal("unconfirmed command reported as committed or late")
			}
			must(t, file.Close())
			must(t, os.Remove(file.Name()))
			if w.tick(t.Context()) == nil {
				t.Fatal("resumed without reconciling")
			}
			recovered := f.open(t, nil)
			if recovered.Stage != "interrupted" || recovered.Status != "unknown" || recovered.Claim.AttemptID != id || recovered.Cancel || f.w.Status().Paused || f.w.Status().Reserved != 1 || len(f.w.supervisor.jobs) != 0 || f.w.Lookup("previous").Phase != "applied" || f.w.Lookup(q.Key).Phase != "unknown" {
				t.Fatal("lost reservation or replayed after ENOSPC")
			}
			f.statuses(t, "running", "blocked")
		})
	}
}
