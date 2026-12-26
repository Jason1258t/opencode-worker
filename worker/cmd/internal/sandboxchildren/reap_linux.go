package sandboxchildren

import (
	"errors"

	"golang.org/x/sys/unix"
)

// Adopt makes the dedicated CLI process responsible for orphaned children. The shared harness
// library must never change its caller's process-wide child ownership.
func Adopt() error {
	return unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
}

// Collect runs after the direct child has been waited on. Some bubblewrap builds
// leave an already exited setup helper for the nearest subreaper. Collect
// successful exits here so the outer Worker still rejects any stray child.
// A live helper is an error and stays under the Worker's supervision on exit.
func Collect() error {
	for {
		var status unix.WaitStatus
		pid, err := unix.Wait4(-1, &status, unix.WNOHANG|unix.WALL, nil)
		switch err {
		case unix.EINTR:
			continue
		case unix.ECHILD:
			return nil
		case nil:
			if pid == 0 || !status.Exited() || status.ExitStatus() != 0 {
				return errors.New("sandbox helper still running or failed")
			}
		default:
			return err
		}
	}
}
