package harness

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	bubblewrap  = "/usr/bin/bwrap"
	proxyBinary = "/run/forge/bridge"
	proxySocket = "/run/forge/relay.sock"
)

// Re-exec the current binary inside the private PID and network namespaces.
// No shell, second installation or dynamic choice of a proxy target is needed.
// The helper receives the same minimal environment as the CLI.
func init() {
	if len(os.Args) < 5 || os.Args[0] != proxyBinary || os.Args[1] != "--forge-loopback" {
		return
	}
	exe, err := os.Executable()
	if err != nil || exe != proxyBinary {
		os.Exit(125)
	}
	os.Exit(runGuest(os.Args[2], os.Args[3:]))
}

func runGuest(port string, argv []string) int {
	ln, err := net.Listen("tcp4", "127.0.0.1:"+port)
	if err != nil {
		fmt.Fprintln(os.Stderr, "cannot bind private relay")
		return 125
	}
	defer ln.Close()
	go forward(context.Background(), ln, "unix", proxySocket)
	child := exec.Command(argv[0], argv[1:]...)
	child.Stdin, child.Stdout, child.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := child.Run(); err != nil {
		if child.ProcessState != nil && child.ProcessState.ExitCode() > 0 {
			return child.ProcessState.ExitCode()
		}
		fmt.Fprintln(os.Stderr, "sandbox CLI failed to start or was terminated")
		return 125
	}
	return 0
}

// Both ends are fixed by the parent. Never parse a destination from guest
// traffic. Limit concurrent sockets and cancel active streams on teardown.
func forward(ctx context.Context, ln net.Listener, network, target string) {
	slots := make(chan struct{}, 32)
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		src, err := ln.Accept()
		if err != nil {
			return
		}
		select {
		case slots <- struct{}{}:
		default:
			src.Close()
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			defer src.Close()
			d := net.Dialer{Timeout: 3 * time.Second}
			dst, err := d.DialContext(ctx, network, target)
			if err != nil {
				return
			}
			defer dst.Close()
			stop := context.AfterFunc(ctx, func() { src.Close(); dst.Close() })
			defer stop()
			done := make(chan struct{})
			go func() {
				defer close(done)
				_, _ = io.Copy(dst, src)
				if writer, ok := dst.(interface{ CloseWrite() error }); ok {
					_ = writer.CloseWrite()
				}
			}()
			io.Copy(src, dst)
			src.Close()
			dst.Close()
			<-done
		}()
	}
}

func (c Config) isolateCLI(ctx context.Context, cmd *exec.Cmd, home string) (func(), error) {
	p, err := isolationPaths(cmd, c.BaseURL, home)
	if err != nil {
		return nil, err
	}
	if err = checkWorkspace(ctx, p.work); err != nil {
		return nil, err
	}
	if _, err = exec.LookPath(bubblewrap); err != nil {
		return nil, errors.New("Linux isolation requires /usr/bin/bwrap")
	}
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	args := []string{bubblewrap, "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
		"--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
		"--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
		"--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
		"--bind", p.work, "/work", "--bind", p.home, linuxHome, "--chdir", "/work",
		"--ro-bind", self, proxyBinary}
	for _, f := range []string{"/lib64", "/usr/lib64", "/usr/share/zoneinfo", "/usr/share/git-core", "/etc/ld.so.cache", "/etc/ssl/openssl.cnf"} {
		if _, e := os.Stat(f); e == nil {
			args = append(args, "--ro-bind", f, f)
		}
	}
	cli := "/run/forge/bin/" + binaries[c.ID]
	launch := []string{cli}
	const entry = "/node_modules/@deepseek-ai/dsh/lib/bin.js"
	if c.ID == "deepseek" && strings.HasSuffix(p.exe, entry) {
		mods := strings.TrimSuffix(p.exe, entry) + "/node_modules"
		node, err := exec.LookPath("node")
		if err != nil {
			return nil, errors.New("dsh requires Node")
		}
		node, err = filepath.EvalSymlinks(node)
		if err != nil || !filepath.IsAbs(node) || strings.HasPrefix(node, p.work+"/") || strings.HasPrefix(p.work+"/", mods+"/") {
			return nil, errors.New("expected external Node and dedicated dsh installation")
		}
		args = append(args, "--ro-bind", mods, "/run/forge/node_modules", "--ro-bind", node, "/run/forge/bin/node")
		launch = []string{"/run/forge/bin/node", "/run/forge" + entry}
	} else {
		args = append(args, "--ro-bind", p.exe, cli)
	}
	// The host socket lives outside both writable mounts. Bind only the socket,
	// never a host runtime directory or the host network namespace.
	dir, err := os.MkdirTemp("/tmp", "forge-relay-")
	if err != nil {
		return nil, err
	}
	socket := filepath.Join(dir, "relay")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		os.Remove(dir)
		return nil, err
	}
	filter, err := socketFilter()
	if err != nil {
		ln.Close()
		os.Remove(dir)
		return nil, err
	}
	cmd.ExtraFiles = []*os.File{filter}
	lifetime, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { forward(lifetime, ln, "tcp4", "127.0.0.1:"+p.port); close(done) }()
	cleanup := func() {
		filter.Close()
		cancel()
		ln.Close()
		<-done
		os.Remove(dir)
	}
	args = append(args, "--ro-bind", socket, proxySocket, "--seccomp", "3", "--", proxyBinary, "--forge-loopback", p.port)
	args = append(args, launch...)
	cmd.Args = append(args, cmd.Args[1:]...)
	cmd.Path = bubblewrap
	cmd.Dir = "/"
	for i, e := range cmd.Env {
		if strings.HasPrefix(e, "PATH=") {
			cmd.Env[i] = "PATH=/run/forge/bin:/usr/bin:/bin"
		}
	}
	return cleanup, nil
}

// The supervisor must provide an exclusive checkout. Reject host IPC endpoints
// and shared inodes before making it writable inside the namespace.
func checkWorkspace(ctx context.Context, root string) error {
	return filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		if d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink > 1 {
			return errors.New("unsafe workspace: special file or hard link")
		}
		return nil
	})
}
