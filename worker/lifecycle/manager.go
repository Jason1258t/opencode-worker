package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Manager owns a single foreground Worker. PID must verify both the
// executable and profile, returning zero only for a confirmed stopped unit.
type Manager interface {
	ID() string
	PID(ctx context.Context, executable, profile string) (int, error)
	Start(context.Context) error
	Stop(context.Context) error
}

type SystemdUser string

func (u SystemdUser) ID() string { return "systemd-user:" + string(u) }

var unitName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,180}\.service$`)

func (u SystemdUser) call(ctx context.Context, args ...string) (string, error) {
	if !unitName.MatchString(string(u)) {
		return "", errors.New("expected an explicit user .service unit")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	args = append([]string{"--user", "--no-pager", "--no-ask-password"}, args...)
	cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", append(args, string(u))...)
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("systemctl --user %s: %w", u, err)
	}
	return strings.TrimSpace(string(out)), nil
}

func (u SystemdUser) Start(ctx context.Context) error { _, err := u.call(ctx, "start"); return err }
func (u SystemdUser) Stop(ctx context.Context) error  { _, err := u.call(ctx, "stop"); return err }
func (u SystemdUser) PID(ctx context.Context, executable, profile string) (int, error) {
	out, err := u.call(ctx, "show", "--property=LoadState,MainPID,ActiveState")
	if err != nil {
		return 0, err
	}
	return systemdPID(out, "/proc", executable, profile)
}

func systemdPID(out, procRoot, executable, profile string) (int, error) {
	fields := map[string]string{}
	for line := range strings.SplitSeq(out, "\n") {
		k, v, _ := strings.Cut(line, "=")
		fields[k] = v
	}
	pid, err := strconv.Atoi(fields["MainPID"])
	if fields["LoadState"] != "loaded" || err != nil {
		return 0, errors.New("unknown unit state")
	}
	if pid == 0 && (fields["ActiveState"] == "inactive" || fields["ActiveState"] == "failed") {
		return 0, nil
	}
	if pid <= 0 || fields["ActiveState"] != "active" {
		return 0, errors.New("unit transitioning")
	}
	proc := filepath.Join(procRoot, strconv.Itoa(pid))
	image, err := os.Stat(filepath.Join(proc, "exe"))
	if err != nil {
		return 0, err
	}
	want, err := os.Stat(executable)
	if err != nil || !os.SameFile(image, want) {
		return 0, errors.New("unit running a different binary")
	}
	args, err := os.ReadFile(filepath.Join(proc, "cmdline"))
	if err != nil || string(args) != executable+"\x00--config\x00"+profile+"\x00serve\x00" {
		return 0, errors.New("unexpected service command line")
	}
	return pid, nil
}
