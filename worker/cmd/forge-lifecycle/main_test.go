package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	worker "forge.local/worker"
	"forge.local/worker/config"
	"forge.local/worker/lifecycle"
)

// Exercise the actual worker parser via both compiled binaries, with no
// existing installation, private key file, daemon or network dependency.
func TestSignedWorkerCLI(t *testing.T) {
	dir := t.TempDir()
	profile := filepath.Join(dir, "worker.yaml")
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(config.Init(profile))
	c, err := config.Load(profile)
	check(err)
	w, err := worker.Open(t.Context(), c, worker.Ports{})
	check(err)
	w.Close()
	for _, name := range []string{"forge-spirits", "forge-lifecycle"} {
		build := exec.CommandContext(t.Context(), "go", "build", "-o", filepath.Join(dir, name), "../"+name)
		build.Env = append(os.Environ(), "GOPROXY=off", "GOTOOLCHAIN=local")
		if data, err := build.CombinedOutput(); err != nil {
			t.Fatal(err, string(data))
		}
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	check(err)
	binary, err := os.ReadFile(filepath.Join(dir, "forge-spirits"))
	check(err)
	sign := func(v string) {
		t.Helper()
		m := lifecycle.Manifest{Product: "forge-spirits", Version: v, API: 1, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH, SHA256: fmt.Sprintf("%x", sha256.Sum256(binary))}
		data, err := json.Marshal(lifecycle.Release{Manifest: m, Signature: ed25519.Sign(key, m.SigningBytes())})
		check(err)
		check(os.WriteFile(filepath.Join(dir, "release.json"), data, 0600))
	}
	run := func(ok bool, args ...string) lifecycle.Status {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), filepath.Join(dir, "forge-lifecycle"), append([]string{"--config", profile}, args...)...)
		data, err := cmd.CombinedOutput()
		var r struct {
			Version int
			OK      bool
			Data    lifecycle.Status
		}
		if (err == nil) != ok || json.Unmarshal(data, &r) != nil || r.Version != 1 || r.OK != ok {
			t.Fatalf("%v: %v %s", args, err, data)
		}
		return r.Data
	}
	sign("1.0.0")
	run(false, "init", dir)
	run(true, "init", dir, "--public-key", base64.StdEncoding.EncodeToString(pub))
	descriptor := filepath.Join(dir, "module.json")
	check(os.WriteFile(descriptor, []byte(`{"id":"lint","version":"1.0.0","api":1,"minWorker":"1.0.0","maxWorkerExclusive":"2.0.0","capabilities":["lint"],"permissions":[],"restrictions":["offline"]}`), 0600))
	run(true, "module", "add", descriptor)
	if got := run(true, "module", "list").Modules; len(got) != 1 || got[0].ID != "lint" {
		t.Fatal(got)
	}
	sign("1.1.0")
	if s := run(true, "check", dir); s.Current.Version != "1.0.0" || s.Candidate.Version != "1.1.0" {
		t.Fatal(s)
	}
	run(true, "apply", dir)
	if s := run(true, "status"); s.Current.Version != "1.1.0" {
		t.Fatal(s)
	}
	run(false, "rollback", "1.0.0")
	s := run(true, "rollback", "1.1.0")
	if len(s.Modules) != 1 {
		t.Fatal("registry lost after rollback")
	}
	run(true, "module", "remove", "lint")
	if s.Current.Version != "1.0.0" {
		t.Fatal(s)
	}
	if out, err := exec.CommandContext(t.Context(), s.Executable, "--config", profile, "config", "validate").CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
}

func TestCLIRejectsImplicitProfileAndTrust(t *testing.T) {
	for _, args := range [][]string{
		{"status"},
		{"--config", "unused", "init", "bundle"},
		{"--config", "unused", "init", "bundle", "--public-key", "bad"},
		{"--config", "unused", "apply", "bundle", "--public-key", "bad"},
		{"rollback"},
		{"module", "add"},
	} {
		cmd := command()
		cmd.SetArgs(args)
		if err := cmd.ExecuteContext(t.Context()); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}
