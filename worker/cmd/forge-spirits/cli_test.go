package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// This test launches the compiled CLI, including an independently owned server.
func TestCLI(t *testing.T) {
	dir, e := os.MkdirTemp("/tmp", "forge-cli-")
	if e != nil {
		t.Fatal(e)
	}
	defer os.RemoveAll(dir)
	bin := filepath.Join(dir, "forge-spirits")
	if out, e := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); e != nil {
		t.Fatal(e, string(out))
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	path := filepath.Join(dir, "worker.yaml")
	t.Setenv("FS_CONFIG", path)
	t.Setenv("FS_PROJECTS_DIR", "")
	cmd := func(args ...string) *exec.Cmd {
		return exec.CommandContext(ctx, bin, append([]string{"--json"}, args...)...)
	}
	run := func(code int, args ...string) json.RawMessage {
		t.Helper()
		out, e := cmd(args...).Output()
		var exit *exec.ExitError
		var r reply
		if e != nil && (!errors.As(e, &exit) || exit.ExitCode() != code) || e == nil && code != 0 || json.Unmarshal(out, &r) != nil || r.exit() != code || r.Version != 1 {
			t.Fatalf("%v: expected %d, got %s %v", args, code, out, e)
		}
		return r.Data
	}
	read := func(data []byte, key string) string {
		t.Helper()
		var v map[string]any
		if json.Unmarshal(data, &v) != nil {
			t.Fatal(string(data))
		}
		s, _ := v[key].(string)
		if s == "" {
			t.Fatal(key, string(data))
		}
		return s
	}
	run(0, "init")
	stat, _ := os.Stat(path)
	run(0, "init")
	if after, _ := os.Stat(path); stat.Mode().Perm() != 0600 || !after.ModTime().Equal(stat.ModTime()) {
		t.Fatal("init is not private or idempotent")
	}
	defaults, e := os.ReadFile(path)
	if e != nil || !bytes.Contains(defaults, []byte("modules: []")) {
		t.Fatal("expected a profile without executors", e)
	}
	enabled := bytes.Replace(defaults, []byte("modules: []"), []byte("modules: [{id: demo, enabled: true, configFile: demo.yaml}]"), 1)
	if e = os.WriteFile(filepath.Join(dir, "demo.yaml"), []byte("version: 1\ndurationMs: 1800\n"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(path, enabled, 0600); e != nil {
		t.Fatal(e)
	}
	run(0, "config", "validate")
	run(0, "config", "doctor")
	run(3, "status")
	run(2, "task", "queue", "p", "x")
	var daemon *exec.Cmd
	start := func() {
		daemon = cmd("serve")
		daemon.Stderr = os.Stderr
		if e := daemon.Start(); e != nil {
			t.Fatal(e)
		}
		for range 100 {
			if cmd("status").Run() == nil {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatal("daemon failed")
	}
	stop := func(key string) {
		run(0, "stop", "--key", key)
		if e := daemon.Wait(); e != nil {
			t.Fatal(e)
		}
	}
	defer func() {
		if daemon != nil && daemon.ProcessState == nil {
			daemon.Process.Kill()
			daemon.Wait()
		}
	}()
	start()
	run(5, "serve")
	run(6, "command", "show", "missing")
	original, _ := os.ReadFile(path)
	wrong := filepath.Join(dir, "wrong.yaml")
	if e = os.WriteFile(wrong, bytes.Replace(original, []byte("id: home"), []byte("id: other"), 1), 0600); e != nil {
		t.Fatal(e)
	}
	run(4, "--config", wrong, "status")
	run(0, "module", "list")
	run(0, "project", "init", "p", "--root", dir)
	run(0, "project", "list")
	task := func(name string) string { return read(run(0, "task", "create", "p", "--title", name), "taskId") }
	id := task("demo")
	run(5, "task", "edit", "p", id, "--revision", "7", "--title", "invalid")
	run(0, "task", "edit", "p", id, "--revision", "1", "--title", "replacement")
	run(0, "task", "list", "p")
	remove := task("delete")
	run(0, "task", "delete", "p", remove, "--revision", "1")
	queue := func() { run(0, "task", "queue", "p", id, "--revision", "2", "--key", "repeat") }
	queue()
	queue()
	attempt := func(task, status string) map[string]any {
		t.Helper()
		for range 100 {
			var list []map[string]any
			data := run(0, "attempt", "list", "p", task)
			if json.Unmarshal(data, &list) != nil || len(list) > 1 {
				t.Fatal(string(data))
			}
			if len(list) == 1 && list[0]["status"] == status {
				return list[0]
			}
			time.Sleep(40 * time.Millisecond)
		}
		t.Fatal(status)
		return nil
	}
	a := attempt(id, "running")
	sid := a["sessionIds"].([]any)[0].(string)
	follow := cmd("session", "tail", sid, "--follow")
	stdout, e := follow.StdoutPipe()
	if e != nil {
		t.Fatal(e)
	}
	if e = follow.Start(); e != nil {
		t.Fatal(e)
	}
	var line reply
	if e = json.NewDecoder(stdout).Decode(&line); e != nil || !strings.Contains(string(line.Data), "streaming") {
		t.Fatal(e, line)
	}
	if e = follow.Process.Signal(os.Interrupt); e != nil {
		t.Fatal(e)
	}
	if e = follow.Wait(); e != nil {
		t.Fatal(e)
	}
	run(0, "pause", "--key", "hold")
	second := task("queued")
	run(0, "task", "queue", "p", second, "--revision", "1")
	done := attempt(id, "completed")
	if done["attemptId"] != a["attemptId"] || !strings.Contains(string(run(0, "session", "tail", sid)), `"revision":"2"`) {
		t.Fatal("follow stopped the task")
	}
	run(0, "logs", "--attempt", done["attemptId"].(string))
	epoch := read(run(0, "status"), "epoch")
	stop("stop-first")
	start()
	run(0, "stop", "--key", "stop-first")
	status := run(0, "status")
	if read(status, "epoch") == epoch || !bytes.Contains(status, []byte(`"paused":true`)) || !bytes.Contains(status, []byte(`"queued":1`)) {
		t.Fatal(string(status))
	}
	run(0, "command", "show", "hold")
	queue()
	attempt(id, "completed")
	report := run(0, "report", "show", done["reportId"].(string))
	var rep struct{ Artifacts []struct{ ArtifactID string } }
	if json.Unmarshal(report, &rep) != nil || len(rep.Artifacts) != 1 {
		t.Fatal(string(report))
	}
	output := filepath.Join(dir, "download")
	for _, code := range []int{0, 1} {
		run(code, "artifact", "get", rep.Artifacts[0].ArtifactID, "--output", output)
	}
	run(0, "resume")
	next := attempt(second, "running")
	for range 2 {
		run(0, "attempt", "cancel", next["attemptId"].(string), "--key", "cancel")
	}
	attempt(second, "cancelled")
	stop("stop-second")
}
