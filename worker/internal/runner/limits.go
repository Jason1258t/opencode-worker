package runner

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"time"
)

// Limits is an operator policy, never supplied by a project or a task.
type Limits struct {
	CPUPercent, MemoryMiB, Tasks, FileMiB, WorkspaceMiB int
}
type budgetKey struct{}
type budget struct {
	dir       *os.File
	fileBytes uint64
}

var errLimits = errors.New("attempt limits require a delegated Linux cgroup v2 service and a supervisor subgroup")

func (l Limits) Validate() error {
	if l.CPUPercent < 1 || l.CPUPercent > 10000 || l.Tasks < 4 || l.Tasks > 65536 ||
		l.MemoryMiB < 16 || l.MemoryMiB > 1<<30 || l.FileMiB < 1 || l.WorkspaceMiB < l.FileMiB || l.WorkspaceMiB > 1<<30 {
		return errors.New("invalid attempt limits")
	}
	_, err := delegation()
	return err
}

// Bound the logical size of visible regular files, never following links.
// Changes during a scan are sampled again. The hard per-file limit is applied
// separately at exec. A filesystem quota is required for a hard aggregate cap.
func withinWorkspace(root string, remaining int64) bool {
	dir, err := os.OpenRoot(root)
	if err != nil {
		return false
	}
	defer dir.Close()
	return fs.WalkDir(dir.FS(), ".", func(path string, d fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) && path != "." {
			return nil
		}
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() {
			return nil
		}
		info, err := d.Info()
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Size() < 0 || info.Size() > remaining {
			return errLimits
		}
		remaining -= info.Size()
		return nil
	}) == nil
}

// RunLimited keeps the supervisor and lifetime observer out of the attempt
// cgroup. Only commands released by a durable process journal enter it.
func RunLimited(ctx context.Context, root string, l *Limits, execute func(context.Context) Result) Result {
	if l == nil {
		return execute(ctx)
	}
	refused := Result{Reason: "resource_limit"}
	j, _ := ctx.Value(processJournalKey{}).(*journal)
	if j == nil || j.root != root || l.Validate() != nil {
		return refused
	}
	dir, err := createGroup(*l)
	if err != nil {
		return refused
	}
	defer func() { dir.Close(); os.Remove(dir.Name()) }()
	op, cancel := context.WithCancel(context.WithValue(ctx, budgetKey{}, budget{dir, uint64(l.FileMiB) << 20}))
	defer cancel()
	max := int64(l.WorkspaceMiB) << 20
	if !withinWorkspace(root, max) {
		return refused
	}
	stopped := make(chan bool, 1)
	go func() {
		ticker := time.NewTicker(500 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-op.Done():
				stopped <- false
				return
			case <-ticker.C:
				if !withinWorkspace(root, max) {
					cancel()
					stopped <- true
					return
				}
			}
		}
	}()
	result := execute(op)
	cancel()
	if <-stopped || !withinWorkspace(root, max) || groupFailed(dir) {
		return refused
	}
	return result
}
