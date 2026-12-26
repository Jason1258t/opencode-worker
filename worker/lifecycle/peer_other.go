//go:build !linux && !darwin

package lifecycle

import "errors"

func peerPID(fd int) (int, error) {
	return 0, errors.New("Worker socket PID unavailable on this platform")
}
