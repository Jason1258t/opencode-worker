package main

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"runtime"

	"golang.org/x/sys/unix"
)

const python = "/usr/bin/python3"

func sandbox(ctx context.Context, work, tmp, entry, p string) (*exec.Cmd, error) {
	filter, err := socketFilter()
	if err != nil {
		return nil, err
	}
	args := []string{"--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
		"--dev", "/dev", "--tmpfs", "/tmp",
		"--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
		"--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
		"--ro-bind", work, "/work", "--ro-bind", entry, "/runner.py", "--chdir", "/work"}
	for _, dir := range []string{"/lib64", "/usr/lib64", "/usr/share/git-core", "/etc/ld.so.cache"} {
		if _, err := os.Stat(dir); err == nil {
			args = append(args, "--ro-bind", dir, dir)
		}
	}
	args = append(args, "--seccomp", "3", "--", python, "-I", "-B", "/runner.py", p)
	cmd := exec.CommandContext(ctx, "/usr/bin/bwrap", args...)
	cmd.ExtraFiles = []*os.File{filter}
	return guest(cmd, "/", "/tmp", "/usr/bin:/bin"), nil
}

// Like harness/seccomp_linux.go, reject alternate ABIs, keyrings and
// asynchronous I/O. Verification has no relay and needs no socket family.
func socketFilter() (*os.File, error) {
	var arch uint32
	switch runtime.GOARCH {
	case "amd64":
		arch = unix.AUDIT_ARCH_X86_64
	case "arm64":
		arch = unix.AUDIT_ARCH_AARCH64
	default:
		return nil, errors.New("unsupported Linux architecture")
	}
	const (
		load  = unix.BPF_LD | unix.BPF_W | unix.BPF_ABS
		equal = unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K
		ret   = unix.BPF_RET | unix.BPF_K
	)
	deny := unix.SockFilter{Code: ret, K: unix.SECCOMP_RET_ERRNO | uint32(unix.EPERM)}
	rules := []unix.SockFilter{
		{Code: load, K: 4}, {Code: equal, K: arch, Jt: 1}, deny,
		{Code: load, K: 0}, {Code: unix.BPF_JMP | unix.BPF_JSET | unix.BPF_K, K: 0x40000000, Jf: 1}, deny,
	}
	for _, nr := range []uint32{unix.SYS_SOCKET, unix.SYS_IO_URING_SETUP, unix.SYS_KEYCTL, unix.SYS_ADD_KEY, unix.SYS_REQUEST_KEY} {
		rules = append(rules, unix.SockFilter{Code: equal, K: nr, Jf: 1}, deny)
	}
	rules = append(rules, unix.SockFilter{Code: ret, K: unix.SECCOMP_RET_ALLOW})
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer w.Close()
	if err := binary.Write(w, binary.LittleEndian, rules); err != nil {
		r.Close()
		return nil, err
	}
	return r, nil
}
