// Package brokertest starts disposable private JetStream servers for tests.
package brokertest

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
)

// Start starts a private JetStream server. Restart simulates a crash,
// retaining the file store but neither the client nor the listening socket.
func Start(t *testing.T) (nc *nats.Conn, restart func() *nats.Conn) {
	t.Helper()
	bin := os.Getenv("FS_TEST_NATS_SERVER")
	if bin == "" {
		t.Skip("set FS_TEST_NATS_SERVER to an absolute nats-server path")
	}
	if !filepath.IsAbs(bin) {
		t.Fatal("FS_TEST_NATS_SERVER must be absolute")
	}

	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	// Keep authentication out of the command line and process environment.
	token := rand.Text()
	config := filepath.Join(root, "server.conf")
	if err := os.WriteFile(config, []byte(fmt.Sprintf("authorization { token: %q }\n", token)), 0600); err != nil {
		t.Fatal(err)
	}

	var cmd *exec.Cmd
	var done chan struct{}
	stop := func() {
		if cmd != nil {
			_ = cmd.Process.Kill()
			<-done
			cmd = nil
		}
		if nc != nil {
			nc.Close()
			nc = nil
		}
	}
	t.Cleanup(stop)
	restart = func() *nats.Conn {
		t.Helper()
		stop()
		// Ask the server for an OS-assigned port, avoiding a bind/release race.
		ports, err := os.MkdirTemp(root, "ports-")
		if err != nil {
			t.Fatal(err)
		}
		proc := exec.Command(bin, "-c", config, "-a", "127.0.0.1", "-p", "-1", "-js", "-sd", filepath.Join(root, "store"), "-ports_file_dir", ports)
		proc.Dir = root
		proc.Env = []string{"HOME=" + root, "TMPDIR=" + root, "LC_ALL=C"}
		if err := proc.Start(); err != nil {
			t.Fatal(err)
		}
		cmd = proc
		done = make(chan struct{})
		go func() { _ = proc.Wait(); close(done) }()
		path := filepath.Join(ports, fmt.Sprintf("%s_%d.ports", filepath.Base(bin), proc.Process.Pid))
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			select {
			case <-done:
				t.Fatalf("test nats-server exited before readiness: %v", proc.ProcessState)
			case <-time.After(20 * time.Millisecond):
			}
			raw, err := os.ReadFile(path)
			var info struct {
				NATS []string `json:"nats"`
			}
			if err != nil || json.Unmarshal(raw, &info) != nil {
				continue
			}
			if len(info.NATS) != 1 || !strings.HasPrefix(info.NATS[0], "nats://127.0.0.1:") {
				t.Fatal("unexpected test broker listener")
			}
			client, err := nats.Connect(info.NATS[0], nats.Token(token), nats.NoReconnect(), nats.Timeout(time.Second))
			if err != nil {
				continue
			}
			js, err := client.JetStream(nats.MaxWait(time.Second))
			if err == nil {
				_, err = js.AccountInfo()
			}
			if err == nil {
				nc = client
				return nc
			}
			client.Close()
		}
		t.Fatal("timeout waiting for private test JetStream server")
		return nil
	}
	return restart(), restart
}
