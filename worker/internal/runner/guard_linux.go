package runner

import (
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// A dedicated subreaper sees this invocation's orphaned descendants, even
// after setsid or closefrom. Never change child adoption in the Worker.
func launch(p permit, guard *os.File) int {
	syscall.CloseOnExec(int(guard.Fd()))
	if unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != nil {
		return 125
	}
	// A closed gate leaves the idle receipt intact. Remove it durably
	// before starting any command. A killed subreaper cannot attest exit.
	if guard.Truncate(0) != nil || guard.Sync() != nil {
		return 125
	}
	term := make(chan os.Signal, 1)
	signal.Notify(term, syscall.SIGTERM)
	defer signal.Stop(term)
	child := exec.Command(p.Argv[0], p.Argv[1:]...)
	if p.FileBytes != 0 {
		// FD 5 is inherited only by the observer. clone3 places the command in
		// the cgroup before any instruction of the caller's command can run.
		syscall.CloseOnExec(5)
		child.SysProcAttr = &syscall.SysProcAttr{UseCgroupFD: true, CgroupFD: 5}
		if unix.Setrlimit(unix.RLIMIT_FSIZE, &unix.Rlimit{Cur: p.FileBytes, Max: p.FileBytes}) != nil {
			return 125
		}
	}
	child.Stdin, child.Stdout, child.Stderr, child.Env = os.Stdin, os.Stdout, os.Stderr, p.Env
	// If cancellation reached the launcher before Start, it still owes
	// the idle receipt once ECHILD is verified.
	result := 125
	select {
	case <-term:
		p.Deadline = time.Now()
	default:
	}
	if p.Deadline.After(time.Now()) && child.Start() == nil {
		result = 0
		timer := time.NewTimer(time.Until(p.Deadline))
		defer timer.Stop()
		done := make(chan error, 1)
		go func() { done <- child.Wait() }()
		finished := false
		select {
		case err := <-done:
			finished = true
			if err != nil {
				result = 1
			}
		case <-timer.C:
			_ = child.Process.Signal(syscall.SIGTERM)
			result = 1
		case <-term:
			p.Deadline = time.Now()
			result = 1
		}
		if !finished {
			select {
			case <-done:
			case <-time.After(500 * time.Millisecond):
				_ = child.Process.Kill()
				<-done
			}
		}
	}
	// No other goroutine is waiting for children after the leader's Wait.
	// Keep the lock until even double-forked descendants have exited.
	for {
		pid, err := syscall.Wait4(-1, nil, syscall.WNOHANG|unix.WALL, nil)
		if err == syscall.ECHILD {
			break
		}
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return 125
		}
		// A detached process outliving the tool invalidates success.
		result = 1
		if pid != 0 {
			continue
		}
		select {
		case <-term:
			if p.Deadline.After(time.Now()) {
				p.Deadline = time.Now()
			}
		default:
		}
		if time.Since(p.Deadline) > 2*time.Second {
			// A missing /proc or unkillable child cannot attest idleness.
			return 125
		}
		if !time.Now().Before(p.Deadline) {
			stopAdopted()
		}
		time.Sleep(25 * time.Millisecond)
	}
	if _, err := guard.WriteString(p.Guard.Token); err != nil || guard.Sync() != nil {
		return 125
	}
	return result
}

// Called only by the sole remaining waiter. An unreaped direct child
// cannot have its PID reused between Wait4(WNOHANG) and the signal.
// Iterate over OS threads because reparenting can choose any thread.
func stopAdopted() {
	threads, err := os.ReadDir("/proc/self/task")
	if err != nil {
		return
	}
	for _, thread := range threads {
		children, err := os.ReadFile("/proc/self/task/" + thread.Name() + "/children")
		if err != nil {
			continue
		}
		for _, s := range strings.Fields(string(children)) {
			pid, err := strconv.Atoi(s)
			if err != nil || pid <= 1 {
				continue
			}
			if got, err := syscall.Wait4(pid, nil, syscall.WNOHANG|unix.WALL, nil); err == nil && got == 0 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	}
}
