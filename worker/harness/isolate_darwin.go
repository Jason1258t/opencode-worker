package harness

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// All paths enter the profile via sandbox parameters. Only numeric ports
// and the local UID are interpolated.
const seatbelt = `(version 1)
 (deny default)
 (allow process-exec process-fork)
 (allow sysctl-read)
 (allow file-read-metadata file-test-existence
  (path-ancestors (param "WORK")) (path-ancestors (param "HOME")) (path-ancestors (param "EXEC"))
  (literal "/var") (literal "/tmp") (literal "/etc"))
 (allow file-read* file-map-executable
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib")
  (subpath "/usr/share") (subpath "/System/Library")
  (literal (param "EXEC")))
 (allow file-read* (literal "/") (literal "/dev/random") (literal "/dev/urandom")
  (literal "/dev/null") (literal "/dev/zero") (literal "/private/etc/localtime") (literal "/private/var/select/sh") (literal "/private/etc/ssl/openssl.cnf"))
 (allow file-write-data (literal "/dev/null"))
 (allow file-read* file-write* (subpath (param "WORK")) (subpath (param "HOME")))
 (allow network-outbound (remote tcp "localhost:PORT"))
`

func isolate(cmd *exec.Cmd, base, home, inbound, id string) error {
	const sandbox = "/usr/bin/sandbox-exec"
	if _, err := exec.LookPath(sandbox); err != nil {
		return errors.New("system sandbox unavailable")
	}
	p, err := isolationPaths(cmd, base, home)
	if err != nil {
		return err
	}
	work, profile, exe := p.work, p.home, p.exe
	policy := strings.Replace(seatbelt, "PORT", p.port, 1)
	if id == "codex" {
		// Managed policy synchronization needs cfprefsd and its generation
		// counters. Do not grant user-preference-read or access to plist files.
		policy += `(allow mach-lookup (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon"))
(allow ipc-posix-shm-read-data (ipc-posix-name "apple.cfprefs.` + strconv.Itoa(os.Getuid()) + `v1") (ipc-posix-name "apple.cfprefs.daemonv1"))
`
	}
	if inbound != "" {
		policy += `(allow network-bind network-inbound (local tcp "localhost:` + inbound + `"))`
	}
	args := []string{sandbox, "-D", "WORK=" + work, "-D", "HOME=" + profile}
	if id == "deepseek" {
		exe, err = nodeProfile(cmd, exe, work, &policy, &args)
		if err != nil {
			return err
		}
	}
	args = append(args, "-D", "EXEC="+exe, "-p", policy, exe)
	cmd.Args = append(args, cmd.Args[1:]...)
	cmd.Path = sandbox
	cmd.Dir = work
	for i, e := range cmd.Env {
		if strings.HasPrefix(e, "PATH=") {
			cmd.Env[i] = "PATH=/usr/bin:/bin"
		}
	}
	return nil
}

// OpenCode v2 --standalone forks a server on an arbitrary localhost port.
// Give the server and client separate policies, each with a single destination.
func openCodeServer(ctx context.Context, client *exec.Cmd, base, home string) (string, func(), error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	addr := ln.Addr().String()
	_, port, err := net.SplitHostPort(addr)
	ln.Close()
	if err != nil {
		return "", nil, err
	}
	if client.Err != nil {
		return "", nil, client.Err
	}
	server := exec.Command(client.Path, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", port)
	server.Dir = client.Dir
	secret := rand.Text()
	client.Env = append(client.Env, "OPENCODE_PASSWORD="+secret, "OPENCODE_SERVER_PASSWORD="+secret)
	server.Env = client.Env
	server.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err = isolate(server, base, home, port, "opencode"); err != nil {
		return "", nil, err
	}
	stdin, err := server.StdinPipe()
	if err != nil {
		return "", nil, err
	}
	stdout, err := server.StdoutPipe()
	if err != nil {
		stdin.Close()
		return "", nil, err
	}
	if err = server.Start(); err != nil {
		stdin.Close()
		stdout.Close()
		return "", nil, err
	}
	ready := make(chan string, 1)
	go func() {
		var r struct{ URL string }
		_ = json.NewDecoder(io.LimitReader(stdout, 4096)).Decode(&r)
		ready <- r.URL
		io.Copy(io.Discard, stdout)
	}()
	stop := func() { stdin.Close(); _ = syscall.Kill(-server.Process.Pid, syscall.SIGKILL); _ = server.Wait() }
	select {
	case endpoint := <-ready:
		if endpoint == "http://"+addr {
			return endpoint, stop, nil
		}
		err = errors.New("sandboxed OpenCode did not bind assigned endpoint")
	case <-ctx.Done():
		err = ctx.Err()
	case <-time.After(10 * time.Second):
		err = errors.New("sandboxed OpenCode startup timed out")
	}
	stop()
	return "", nil, err
}

func (c Config) isolateCLI(ctx context.Context, cmd *exec.Cmd, home string) (func(), error) {
	cleanup := func() {}
	base := c.BaseURL
	if c.ID == "opencode" {
		server, stop, err := openCodeServer(ctx, cmd, c.BaseURL, home)
		if err != nil {
			return nil, err
		}
		cleanup = stop
		base = server
		cmd.Args = append([]string{cmd.Args[0], "run", "--server", server}, cmd.Args[3:]...)
		clientEnv := []string{}
		for _, e := range cmd.Env {
			if !strings.HasPrefix(e, "FS_HARNESS_KEY=") {
				clientEnv = append(clientEnv, e)
			}
		}
		cmd.Env = clientEnv
	}
	if err := isolate(cmd, base, home, "", c.ID); err != nil {
		cleanup()
		return nil, err
	}
	return cleanup, nil
}
