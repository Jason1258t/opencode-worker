package harness

import (
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Cancellation may race the shell's fork. Check the actual group even
// when a surviving process has closed its stdout and stderr.
func TestCancellationDuringFork(t *testing.T) {
	for range 8 {
		leader := checkCancellation(t, "for n in 1 2 3 4 5 6; do sleep 30 >/dev/null 2>&1 & done\nwait")
		pgid, err := strconv.Atoi(leader)
		if err != nil || pgid <= 1 {
			t.Fatal("missing group identity")
		}
		deadline := time.Now().Add(250 * time.Millisecond)
		for {
			members, err := unix.SysctlKinfoProcSlice("kern.proc.pgrp", pgid)
			if err != nil {
				t.Fatal(err)
			}
			live := 0
			for _, member := range members {
				if member.Proc.P_stat != 5 {
					live++
				}
			}
			if live == 0 {
				break
			}
			if time.Now().After(deadline) {
				_ = syscall.Kill(-pgid, syscall.SIGKILL)
				t.Fatalf("%d processes survived cancellation", live)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
}
