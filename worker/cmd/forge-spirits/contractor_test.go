package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	fs "forge.local/worker"
	"forge.local/worker/config"
)

// This test binary is also the explicitly trusted harness fixture. The second
// invocation checks stdin, literal argv and selective inheritance without a shell.
func TestHelperHarness(t *testing.T) {
	if os.Args[len(os.Args)-1] == "crash verifier" {
		// verifyArgv runs on a separate checkout with the proposed patch
		// applied. It must not receive the contractor's credentials.
		data, err := os.ReadFile("answer.txt")
		if err != nil || !bytes.Contains(data, []byte("crash fixture")) || os.Getenv("FORGE_FIXTURE_TOKEN") != "" {
			os.Exit(16)
		}
		holdCrashFixture()
	}
	if os.Getenv("FORGE_FIXTURE_TOKEN") == "" {
		return
	}
	if os.Getenv("FORGE_FIXTURE_TOKEN") != "private-key-value" || os.Getenv("FORGE_FORBIDDEN") != "" || os.Getenv("FS_CONFIG") != "" || os.Args[len(os.Args)-1] != "a b; literal" {
		os.Exit(12)
	}
	data, e := io.ReadAll(os.Stdin)
	if e != nil || !strings.Contains(string(data), "test requirement") {
		os.Exit(13)
	}
	if strings.Contains(string(data), "crash fixture") {
		holdCrashFixture()
	}
	if strings.Contains(string(data), "hold fixture") {
		if e = os.WriteFile("answer.txt", []byte("started once"), 0600); e != nil {
			os.Exit(15)
		}
		time.Sleep(10 * time.Second)
	}
	fmt.Println("private-key-value")
	if e = os.WriteFile("answer.txt", data, 0600); e != nil {
		os.Exit(14)
	}
	os.Exit(0)
}

func holdCrashFixture() {
	if os.WriteFile("answer.txt", []byte("started once"), 0600) != nil {
		os.Exit(14)
	}
	for range 600 {
		if _, err := os.Stat("release"); err == nil {
			if os.WriteFile("answer.txt", []byte("finished once"), 0600) != nil {
				os.Exit(14)
			}
			os.Exit(0)
		}
		time.Sleep(50 * time.Millisecond)
	}
	os.Exit(15)
}

func TestGitContractorCLI(t *testing.T)   { testGitContractorCLI(t, false, "") }
func TestDeliveryPendingCLI(t *testing.T) { testGitContractorCLI(t, true, "") }

func TestCrashContractorCLI(t *testing.T) { testGitContractorCLI(t, false, "work") }

func TestCrashVerifierCLI(t *testing.T) { testGitContractorCLI(t, true, "verify") }

func testGitContractorCLI(t *testing.T, delivery bool, crashDir string) {
	dir, e := os.MkdirTemp("/tmp", "forge-real-")
	if e != nil {
		t.Fatal(e)
	}
	defer os.RemoveAll(dir)
	run := func(command *exec.Cmd) string {
		t.Helper()
		data, e := command.CombinedOutput()
		if e != nil {
			t.Fatalf("%v %v %s", command.Args, e, data)
		}
		return strings.TrimSpace(string(data))
	}
	bin := filepath.Join(dir, "forge-spirits")
	run(exec.Command("go", "build", "-o", bin, "."))
	repo := filepath.Join(dir, "repo")
	if e = os.Mkdir(repo, 0700); e != nil {
		t.Fatal(e)
	}
	git := func(args ...string) string {
		cmd := exec.Command("/usr/bin/git", args...)
		cmd.Dir = repo
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "GIT_CONFIG_NOSYSTEM=1"}
		return run(cmd)
	}
	write := func(path, text string) {
		t.Helper()
		if e = os.WriteFile(path, []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
	}
	git("init", "--template=")
	file := filepath.Join(repo, "answer.txt")
	write(file, "base\n")
	git("add", "answer.txt")
	git("-c", "user.name=fixture", "-c", "user.email=fixture@invalid", "commit", "-m", "fixture")
	sha := git("rev-parse", "HEAD")
	write(file, "uncommitted")
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	t.Setenv("FS_CONFIG", filepath.Join(dir, "worker.yaml"))
	t.Setenv("FORGE_FIXTURE_TOKEN", "private-key-value")
	t.Setenv("FORGE_FORBIDDEN", "should not inherit")
	call := func(args ...string) *exec.Cmd {
		return exec.CommandContext(ctx, bin, append([]string{"--json"}, args...)...)
	}
	cli := func(args ...string) json.RawMessage {
		t.Helper()
		raw := run(call(args...))
		var r reply
		if strings.Contains(raw, "private-key-value") || json.Unmarshal([]byte(raw), &r) != nil || !r.OK {
			t.Fatal("request failed or secret leaked", args)
		}
		return r.Data
	}
	cli("init")
	origin, e := os.ReadFile(os.Getenv("FS_CONFIG"))
	if e != nil {
		t.Fatal(e)
	}
	modules := "modules: [{id: contractor, enabled: true, configFile: contractor.yaml}]"
	if delivery {
		modules = strings.TrimSuffix(modules, "]") + ", {id: delivery, enabled: true, configFile: plan.json}]"
		write(filepath.Join(dir, "plan.json"), fmt.Sprintf(`{"version":1,"projectId":"site","reviewer":"qa","publisher":"release","steps":[{"kind":"branch","target":%q,"ref":"results/site"}]}`, filepath.Join(dir, "remote.git")))
	}
	write(os.Getenv("FS_CONFIG"), strings.Replace(string(origin), "modules: []", modules, 1))
	harness, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	argv := fmt.Sprintf(`[%q, "-test.run=^TestHelperHarness$", "--", "a b; literal"]`, harness)
	verifyArgv := `["/usr/bin/grep", "test requirement", "answer.txt"]`
	if crashDir == "verify" {
		argv = `["/usr/bin/tee", "answer.txt"]`
		verifyArgv = fmt.Sprintf(`[%q, "-test.run=^TestHelperHarness$", "--", "crash verifier"]`, harness)
	}
	profile := fmt.Sprintf(`version: 1
projectId: site
repository: ./repo
commit: "%s"
isolation: trusted
timeoutMs: 12000
paths: [answer.txt]
argv: %s
verifyArgv: %s
envAllow: [FORGE_FIXTURE_TOKEN]
`, sha, argv, verifyArgv)
	write(filepath.Join(dir, "contractor.yaml"), profile)
	cli("config", "doctor")
	server := call("serve")
	server.Stderr = os.Stderr
	if e = server.Start(); e != nil {
		t.Fatal(e)
	}
	defer func() {
		if server.ProcessState == nil {
			server.Process.Kill()
			server.Wait()
		}
	}()
	for range 120 {
		if call("status").Run() == nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if cmd := call("project", "init", "site", "--root", dir); cmd.Run() == nil || cmd.ProcessState.ExitCode() != 4 {
		t.Fatal("wrong project root accepted")
	}
	cli("project", "init", "site", "--root", repo)
	if delivery {
		if cmd := call("delivery", "pending", "other"); cmd.Run() == nil || cmd.ProcessState.ExitCode() != 4 {
			t.Fatal("foreign project accepted")
		}
		if string(cli("delivery", "pending", "site")) != "[]" {
			t.Fatal("unexpected pending deliveries")
		}
	}
	if crashDir != "" {
		var parent, child struct{ TaskID string }
		read := func(out any, args ...string) {
			t.Helper()
			if err := json.Unmarshal(cli(args...), out); err != nil {
				t.Fatal(err)
			}
		}
		read(&parent, "task", "create", "site", "--title", "crash fixture", "--criterion", "test requirement")
		read(&child, "task", "create", "site", "--title", "child", "--depends-on", parent.TaskID)
		for _, id := range []string{child.TaskID, parent.TaskID} {
			cli("task", "queue", "site", id, "--revision", "1")
		}
		waitFor := func(check func() bool) {
			t.Helper()
			for range 250 {
				if check() {
					return
				}
				time.Sleep(40 * time.Millisecond)
			}
			t.Fatal("condition timed out")
		}
		var work string
		waitFor(func() bool {
			files, _ := filepath.Glob(filepath.Join(dir, "data", "work-*", crashDir, "answer.txt"))
			if len(files) != 1 {
				return false
			}
			work = filepath.Dir(files[0])
			data, _ := os.ReadFile(files[0])
			return string(data) == "started once"
		})
		var attempts []struct{ AttemptID, Status, PendingStage string }
		read(&attempts, "attempt", "list", "site", parent.TaskID)
		if len(attempts) != 1 || attempts[0].Status != "running" {
			t.Fatal(attempts)
		}
		id := attempts[0].AttemptID
		patchPath := filepath.Join(filepath.Dir(work), "result.patch")
		var originalPatch []byte
		if crashDir == "verify" {
			originalPatch, e = os.ReadFile(patchPath)
			if e != nil || !bytes.Contains(originalPatch, []byte("crash fixture")) {
				t.Fatal("verifier started without expected patch", e)
			}
		}
		if err := server.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		if server.Wait() == nil {
			t.Fatal("expected SIGKILL")
		}
		cfg, err := config.Load(os.Getenv("FS_CONFIG"))
		if err != nil {
			t.Fatal(err)
		}
		// Expire this isolated fixture's grant with the actual orphan still running.
		db, err := sql.Open("sqlite", cfg.Tasks.Path)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec("UPDATE grants SET data=json_set(data,'$.ValidUntil','2001-01-01T00:00:00Z') WHERE attempt=?", id)
		if err != nil {
			t.Fatal(err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
		start := func() {
			server = call("serve")
			if err := server.Start(); err != nil {
				t.Fatal(err)
			}
			waitFor(func() bool { return call("status").Run() == nil })
		}
		start()
		cli("pause")
		refuse := func(args ...string) {
			t.Helper()
			if call(args...).Run() == nil {
				t.Fatal("unsafe operation", args)
			}
		}
		refuse("attempt", "inspect", id)
		write(filepath.Join(work, "release"), "ok")
		waitFor(func() bool { return call("attempt", "inspect", id).Run() == nil })
		var snapshot struct{ Proof, Workspace string }
		read(&snapshot, "attempt", "inspect", id)
		if snapshot.Proof == "" || snapshot.Workspace == "" {
			t.Fatal(snapshot)
		}
		refuse("attempt", "resolve", id, snapshot.Proof, "--confirm-stopped")
		flags := []string{"attempt", "resolve", id, snapshot.Proof, "--confirm-stopped", "--confirm-effects"}
		write(filepath.Join(work, "answer.txt"), "changed")
		refuse(flags...)
		write(filepath.Join(work, "answer.txt"), "finished once")
		cli("stop")
		if e = server.Wait(); e != nil {
			t.Fatal(e)
		}
		start()
		refuse(flags...)
		read(&snapshot, "attempt", "inspect", id)
		flags[3] = snapshot.Proof
		var state fs.State
		read(&state, "status")
		if !state.Paused || state.Reserved != 1 {
			t.Fatal(state)
		}
		cli(flags...)
		cli("stop")
		if e = server.Wait(); e != nil {
			t.Fatal(e)
		}
		start()
		cli(flags...)
		read(&state, "status")
		if !state.Paused || state.Reserved != 0 {
			t.Fatal(state)
		}
		read(&attempts, "attempt", "list", "site", parent.TaskID)
		if len(attempts) != 1 || attempts[0].AttemptID != id || attempts[0].Status != "failed" {
			t.Fatal(attempts)
		}
		var report struct{ Verification, PackageID string }
		read(&report, "report", "show", snapshot.Proof)
		if report.Verification != "blocked" || report.PackageID != "" {
			t.Fatal(report)
		}
		for key, status := range map[string]string{child.TaskID: "blocked", parent.TaskID: "failed"} {
			var card struct{ Status string }
			read(&card, "task", "show", "site", key)
			if card.Status != status {
				t.Fatal(card)
			}
		}
		if crashDir == "verify" {
			retained, err := os.ReadFile(patchPath)
			if err != nil || !bytes.Equal(retained, originalPatch) {
				t.Fatal("interrupted verification lost or changed the patch", err)
			}
			if string(cli("delivery", "pending", "site")) != "[]" {
				t.Fatal("unverified patch offered for delivery")
			}
			for _, name := range []string{"remote.git", "data/delivery"} {
				if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
					t.Fatal("unexpected delivery effect", name)
				}
			}
		}
		body, _ := os.ReadFile(filepath.Join(work, "answer.txt"))
		source, _ := os.ReadFile(file)
		if string(body) != "finished once" || string(source) != "uncommitted" || git("rev-parse", "HEAD") != sha || string(cli("attempt", "list", "site", child.TaskID)) != "[]" {
			t.Fatal("lost workspace, modified checkout or started child")
		}
		cli("stop")
		if e = server.Wait(); e != nil {
			t.Fatal(e)
		}
		return
	}
	var card struct{ TaskID string }
	if e = json.Unmarshal(cli("task", "create", "site", "--title", "test issue", "--criterion", "test requirement"), &card); e != nil {
		t.Fatal(e)
	}
	for range 2 {
		cli("task", "queue", "site", card.TaskID, "--revision", "1", "--key", "once")
	}
	var attempts []struct{ AttemptID, ReportID, Status, BaseCommit, ContractorResult string }
	for range 150 {
		if e = json.Unmarshal(cli("attempt", "list", "site", card.TaskID), &attempts); e != nil {
			t.Fatal(e)
		}
		if len(attempts) > 0 && attempts[0].ReportID != "" {
			break
		}
		time.Sleep(60 * time.Millisecond)
	}
	status := "completed"
	if delivery {
		status = "delivering"
	}
	if len(attempts) != 1 || attempts[0].Status != status || attempts[0].BaseCommit != sha {
		t.Fatal(attempts)
	}
	var report struct {
		Verification, PackageID string
		Artifacts               []struct{ ArtifactID, Name, SHA256 string }
	}
	if e = json.Unmarshal(cli("report", "show", attempts[0].ReportID), &report); e != nil || len(report.Artifacts) != 1 || report.Verification != "passed" || report.PackageID != report.Artifacts[0].SHA256 || report.Artifacts[0].Name != "result.patch" {
		t.Fatal(report, e)
	}
	if delivery {
		raw := cli("delivery", "pending", "site")
		var items []fs.DeliveryCandidate
		var fields []map[string]any
		if json.Unmarshal(raw, &items) != nil || len(items) != 1 || json.Unmarshal(raw, &fields) != nil || len(fields[0]) != 10 {
			t.Fatal("unexpected pending delivery fields")
		}
		c := items[0]
		if c.ProjectID != "site" || c.TaskID != card.TaskID || c.AttemptID != attempts[0].AttemptID || c.BaseCommit != sha ||
			c.SHA256 != report.PackageID || c.ArtifactID != report.Artifacts[0].ArtifactID || len(c.DeliveryID) != 64 ||
			len(c.ProfileID) != 64 || len(c.Tree) != 40 || fields[0]["tree"] != c.Tree || fields[0]["profileId"] != c.ProfileID || !c.Due.After(time.Now()) {
			t.Fatal("wrong delivery candidate", c)
		}
		for _, name := range []string{"remote.git", "data/delivery"} {
			if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
				t.Fatal("read created delivery state", name)
			}
		}
		cli("stop")
		if e = server.Wait(); e != nil {
			t.Fatal(e)
		}
		return
	}
	patch := filepath.Join(dir, "out.patch")
	cli("artifact", "get", report.Artifacts[0].ArtifactID, "--output", patch)
	data, e := os.ReadFile(patch)
	if e != nil || !strings.Contains(string(data), "-base") || !strings.Contains(string(data), "+- test requirement") {
		t.Fatal(string(data), e)
	}
	data, e = os.ReadFile(file)
	if e != nil || string(data) != "uncommitted" || git("rev-parse", "HEAD") != sha {
		t.Fatal("original checkout mutated")
	}
	// Cancellation must also stop the live job. A graceful daemon stop
	// with an unconfirmed outcome retains the slot and work after restart.
	var jobs []struct {
		AttemptID, Status, PendingStage string
		WorkspaceRetained               bool
	}
	wait := func(status string) {
		t.Helper()
		for range 120 {
			if e = json.Unmarshal(cli("attempt", "list", "site", card.TaskID), &jobs); e != nil {
				t.Fatal(e)
			}
			if len(jobs) == 1 && jobs[0].Status == status {
				return
			}
			time.Sleep(35 * time.Millisecond)
		}
		t.Fatal("missing attempt state", status, jobs)
	}
	hold := func() {
		t.Helper()
		if e = json.Unmarshal(cli("task", "create", "site", "--title", "hold fixture", "--criterion", "test requirement"), &card); e != nil {
			t.Fatal(e)
		}
		cli("task", "queue", "site", card.TaskID, "--revision", "1")
		wait("running")
		for range 120 {
			files, _ := filepath.Glob(filepath.Join(dir, "data", "work-"+jobs[0].AttemptID+"-*", "work", "answer.txt"))
			if len(files) == 1 {
				if data, _ := os.ReadFile(files[0]); string(data) == "started once" {
					return
				}
			}
			time.Sleep(35 * time.Millisecond)
		}
		t.Fatal("fixture failed to start")
	}
	hold()
	cli("attempt", "cancel", jobs[0].AttemptID)
	wait("cancelled")
	if !jobs[0].WorkspaceRetained {
		t.Fatal("cancelled work removed")
	}
	hold()
	id := jobs[0].AttemptID
	cli("stop")
	if e = server.Wait(); e != nil {
		t.Fatal(e)
	}
	server = call("serve")
	if e = server.Start(); e != nil {
		t.Fatal(e)
	}
	for range 120 {
		if call("status").Run() == nil {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	wait("unknown")
	if jobs[0].AttemptID != id || jobs[0].PendingStage != "interrupted" || !jobs[0].WorkspaceRetained {
		t.Fatal("unconfirmed work relaunched or removed", jobs)
	}
	cli("stop")
	if e = server.Wait(); e != nil {
		t.Fatal(e)
	}
}
