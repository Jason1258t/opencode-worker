//go:build !linux

package runner

import (
	"os"
	"runtime"
	"syscall"
)

// Preserve the read-only, locked descriptor across exec on Darwin. A
// descendant inheriting it keeps the attempt busy even after setsid.
func launch(p permit, guard *os.File) int {
	_ = syscall.Exec(p.Argv[0], p.Argv, p.Env)
	runtime.KeepAlive(guard)
	return 125
}
