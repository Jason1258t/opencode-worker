package harness

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Re-run only this test as the sandboxed CLI to inspect the kernel policy.
func TestLinuxBoundary(t *testing.T) {
	if parent := os.Getenv("FORGE_TEST_PARENT_NET"); parent != "" {
		current, err := os.Readlink("/proc/self/ns/net")
		if err != nil || current == parent {
			t.Fatal("host network namespace")
		}
		if os.Getenv("HOME") != linuxHome || os.Getenv("UPSTREAM") != "" || os.Getenv("NODE_OPTIONS") != "" {
			t.Fatal("unexpected environment")
		}
		if cwd, _ := os.Getwd(); cwd != "/work" {
			t.Fatalf("workspace %q", cwd)
		}
		if _, err := os.Stat("/etc/passwd"); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("host /etc visible")
		}
		if err := unix.Unshare(unix.CLONE_NEWUSER); err == nil {
			t.Fatal("nested user namespace permitted")
		}
		fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM, 0)
		if err == nil {
			unix.Close(fd)
		}
		if !errors.Is(err, unix.EPERM) {
			t.Fatalf("expected socket filter, got %v", err)
		}
		if f, err := os.OpenFile("/run/forge/bin/opencode", os.O_WRONLY, 0); err == nil {
			f.Close()
			t.Fatal("executable writable")
		}
		fmt.Println("ISOLATED")
		return
	}
	requireSandbox(t)
	p, err := os.Readlink("/proc/self/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("UPSTREAM", "synthetic")
	t.Setenv("NODE_OPTIONS", "invalid")
	c := fixture(t, "")
	c.Isolate = true
	c.Binary, err = os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	cmd, err := c.prepare(home)
	if err != nil {
		t.Fatal(err)
	}
	cmd.Args = []string{cmd.Path, "-test.run=^TestLinuxBoundary$", "-test.v"}
	cmd.Env = append(cmd.Env, "FORGE_TEST_PARENT_NET="+p)
	cleanup, err := c.isolateCLI(t.Context(), cmd, home)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	out, err := cmd.CombinedOutput()
	if err != nil || !bytes.Contains(out, []byte("ISOLATED")) {
		t.Fatalf("probe: %v %s", err, out)
	}
}

func TestLinuxCancellation(t *testing.T) {
	requireSandbox(t)
	started, closed := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			close(closed)
		case <-time.After(8 * time.Second):
		}
	}))
	defer server.Close()
	c := fixture(t, "sleep 60 &\n/usr/bin/curl -fsS "+server.URL+"\nwait")
	c.Dir = t.TempDir()
	c.Isolate = true
	c.BaseURL = server.URL + "/v1"
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- Run(ctx, c, "test", nil, nil) }()
	select {
	case <-started:
	case err := <-done:
		t.Fatalf("no stream: %v", err)
	case <-ctx.Done():
		t.Fatal("startup timeout")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("sandbox still active")
	}
	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("relay socket still active")
	}
}

func TestLinuxIsolationRefusal(t *testing.T) {
	_, statErr := os.Stat(bubblewrap)
	if os.Getenv("FORGE_TEST_DENIED") != "1" && !os.IsNotExist(statErr) {
		t.Skip("requires a host denying namespaces")
	}
	c := fixture(t, "echo UNSAFE >started")
	c.Dir = t.TempDir()
	c.Isolate = true
	var diag bytes.Buffer
	if err := Run(t.Context(), c, "test", nil, &diag); err == nil || (!strings.Contains(diag.String(), "bwrap:") && !strings.Contains(err.Error(), "requires /usr/bin/bwrap")) {
		t.Fatalf("expected bwrap refusal, got %v %q", err, diag.String())
	}
	if _, err := os.Stat(filepath.Join(c.Dir, "started")); !os.IsNotExist(err) {
		t.Fatal("unsandboxed fallback")
	}
	t.Log(strings.TrimSpace(diag.String()))
}

func TestLinuxRejectsHostSocket(t *testing.T) {
	c := fixture(t, "echo UNSAFE")
	c.Dir = t.TempDir()
	c.Isolate = true
	ln, err := net.Listen("unix", filepath.Join(c.Dir, "host.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if err := Run(t.Context(), c, "test", nil, nil); err == nil || !strings.Contains(err.Error(), "unsafe workspace") {
		t.Fatalf("expected refusal, got %v", err)
	}
}

func TestLinuxRejectsHardLink(t *testing.T) {
	c := fixture(t, "echo UNSAFE")
	c.Dir = t.TempDir()
	c.Isolate = true
	if err := os.Link(c.Binary, filepath.Join(c.Dir, "shared")); err != nil {
		t.Fatal(err)
	}
	if err := Run(t.Context(), c, "test", nil, nil); err == nil || !strings.Contains(err.Error(), "unsafe workspace") {
		t.Fatalf("expected refusal, got %v", err)
	}
}
