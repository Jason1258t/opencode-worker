package runner

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// Preparing is valid only on attempts with a Guard. Pre-upgrade zeroes can
// include a running tool, so never reuse that value as proof of no Start.
const Preparing = -1

// Guard identifies the private file shared with the launcher. Keep it outside
// both checkouts. A missing, copied or replaced file is not proof of exit.
type Guard struct {
	OS, Token string
	Dev, Ino  uint64
}

func (g *Guard) path(root string) string {
	return filepath.Join(filepath.Dir(root), ".process-"+g.Token)
}

func NewGuard(root string) (*Guard, error) {
	g := &Guard{OS: runtime.GOOS, Token: rand.Text()}
	f, err := os.OpenFile(g.path(root), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if runtime.GOOS == "linux" {
		if _, err = f.WriteString(g.Token); err != nil {
			return nil, err
		}
	}
	if err = f.Sync(); err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	s := info.Sys().(*syscall.Stat_t)
	g.Dev, g.Ino = uint64(s.Dev), s.Ino
	return g, nil
}

var errGuard = errors.New("process lifetime unconfirmed")

func (g *Guard) matches(f *os.File) bool {
	info, err := f.Stat()
	if err != nil {
		return false
	}
	s := info.Sys().(*syscall.Stat_t)
	return g.OS == runtime.GOOS && g.Token != "" && s.Ino == g.Ino && uint64(s.Dev) == g.Dev && s.Uid == uint32(os.Geteuid()) &&
		s.Nlink == 1 && info.Mode().IsRegular() && info.Mode().Perm() == 0600
}

func (g *Guard) lock(root string, write bool) (*os.File, error) {
	if strings.Contains(g.Token, "/") {
		return nil, errGuard
	}
	flags := os.O_RDONLY
	if write {
		flags = os.O_RDWR
	}
	f, err := os.OpenFile(g.path(root), flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if g.matches(f) && syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) == nil {
		return f, nil
	}
	f.Close()
	return nil, errGuard
}

// Idle never signals a process. Linux also requires the subreaper's receipt.
// The preparing state precedes permission to execute even if Start returned.
func (g *Guard) Idle(root string, pgid int) bool {
	f, err := g.lock(root, false)
	if err != nil {
		return false
	}
	defer f.Close()
	if pgid == Preparing {
		return true
	}
	if pgid <= 1 || pgid > 1<<31-1 || syscall.Kill(-pgid, 0) != syscall.ESRCH {
		return false
	}
	if runtime.GOOS != "linux" {
		return true
	}
	b, err := io.ReadAll(io.LimitReader(f, int64(len(g.Token))+1))
	return err == nil && string(b) == g.Token
}

func (g *Guard) Remove(root string) {
	if f, err := g.lock(root, false); err == nil {
		defer f.Close()
		_ = os.Remove(g.path(root))
	}
}

type processJournalKey struct{}
type journal struct {
	root  string
	guard *Guard
	write func(int) error
}

func WithProcessJournal(ctx context.Context, root string, g *Guard, write func(int) error) context.Context {
	return context.WithValue(ctx, processJournalKey{}, &journal{root: root, guard: g, write: write})
}

// A blocked launcher sees neither tool argv nor environment before the PGID
// commit. Losing the parent closes the private pipe. Partial JSON cannot
// authorize exec. Keep stdin for the tool and leave stdout/stderr unchanged.
type permit struct {
	Argv, Env []string
	Guard     Guard
	Deadline  time.Time
	FileBytes uint64
}

const launcher = "forge-spirits/launch-v1"

func init() {
	if len(os.Args) != 1 || os.Args[0] != launcher {
		return
	}
	gate := os.NewFile(3, "gate")
	guard := os.NewFile(4, "guard")
	var p permit
	err := json.NewDecoder(gate).Decode(&p)
	gate.Close()
	if err != nil || !p.Guard.matches(guard) || len(p.Argv) == 0 || !filepath.IsAbs(p.Argv[0]) || !p.Deadline.After(time.Now()) {
		syscall.Exit(125)
	}
	syscall.Exit(launch(p, guard))
}

func (j *journal) run(ctx context.Context, cmd *exec.Cmd) error {
	if err := j.write(Preparing); err != nil {
		return err
	}
	guard, err := j.guard.lock(j.root, runtime.GOOS == "linux")
	if err != nil {
		return err
	}
	defer guard.Close()
	read, send, err := os.Pipe()
	if err != nil {
		return err
	}
	defer read.Close()
	defer send.Close()
	deadline, ok := ctx.Deadline()
	if !ok {
		return errors.New("missing attempt deadline")
	}
	p := permit{Argv: cmd.Args, Env: cmd.Env, Guard: *j.guard, Deadline: deadline}
	cmd.Path, err = os.Executable()
	if err != nil {
		return err
	}
	if runtime.GOOS == "linux" {
		cmd.Path = "/proc/self/exe"
	}
	cmd.Args = []string{launcher}
	cmd.Env = []string{}
	cmd.ExtraFiles = []*os.File{read, guard}
	if limits, ok := ctx.Value(budgetKey{}).(budget); ok {
		cmd.ExtraFiles = append(cmd.ExtraFiles, limits.dir)
		p.FileBytes = limits.fileBytes
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	read.Close()
	guard.Close()
	pgid := cmd.Process.Pid
	err = j.write(pgid)
	if err == nil {
		err = ctx.Err()
	}
	if err == nil {
		err = json.NewEncoder(send).Encode(p)
	}
	send.Close()
	waitErr := cmd.Wait()
	// After Wait the numeric group ID may already have been reused.
	// Only probe it during readback. Never kill a group from history.
	if err != nil {
		return err
	}
	if !j.guard.Idle(j.root, pgid) {
		return errGuard
	}
	return waitErr
}
