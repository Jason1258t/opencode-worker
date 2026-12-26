package lifecycle

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	worker "forge.local/worker"
	"forge.local/worker/config"
)

const healthy = `#!/bin/sh
printf '{"version":1,"ok":true,"data":{"config":"%s","valid":true}}\n' "$2"
`

type fixture struct {
	t          *testing.T
	path, root string
	c          config.Config
	key        ed25519.PrivateKey
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func setup(t *testing.T, paused bool) *fixture {
	t.Helper()
	return setupIn(t, paused, t.TempDir())
}
func setupIn(t *testing.T, paused bool, dir string) *fixture {
	t.Helper()
	path := filepath.Join(dir, "worker.yaml")
	must(t, config.Init(path))
	c, err := config.Load(path)
	must(t, err)
	w, err := worker.Open(t.Context(), c, worker.Ports{})
	must(t, err)
	defer w.Close()
	if paused {
		r, err := w.Apply(worker.Command{ID: "operator", Actor: "local", Action: "pause"}, true, nil)
		must(t, err)
		if r.Phase != "applied" {
			t.Fatal(r.Phase)
		}
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	return &fixture{t, path, filepath.Join(c.Worker.DataDir, "lifecycle"), c, key}
}

func (f *fixture) bundle(v, program string, edit ...func(*Manifest)) string {
	f.t.Helper()
	dir := f.t.TempDir()
	must(f.t, os.WriteFile(filepath.Join(dir, binaryName), []byte(program), 0600))
	m := Manifest{binaryName, v, runtime.GOOS, runtime.GOARCH, 1, fmt.Sprintf("%x", sha256.Sum256([]byte(program)))}
	for _, fn := range edit {
		fn(&m)
	}
	r := Release{m, ed25519.Sign(f.key, m.SigningBytes())}
	must(f.t, writeJSON(filepath.Join(dir, "release.json"), r))
	return dir
}

func (f *fixture) run(action, arg string) (Status, error) {
	q := Request{Config: f.path, Action: action, Argument: arg}
	if action == "init" {
		q.TrustKey = f.key.Public().(ed25519.PublicKey)
	}
	return Run(f.t.Context(), q)
}

func (f *fixture) ok(action, arg string) Status {
	f.t.Helper()
	s, err := f.run(action, arg)
	must(f.t, err)
	return s
}

func (f *fixture) reject(action, arg, reason string) {
	f.t.Helper()
	if _, err := f.run(action, arg); err == nil || !strings.Contains(err.Error(), reason) {
		f.t.Fatalf("expected %s rejection %q, got %v", action, reason, err)
	}
}

func (f *fixture) current() string {
	s, err := os.Readlink(filepath.Join(f.root, "current"))
	must(f.t, err)
	return s
}

func TestAtomicUpgradeAndRollback(t *testing.T) {
	for _, paused := range []bool{false, true} {
		t.Run(fmt.Sprintf("paused=%v", paused), func(t *testing.T) {
			f := setup(t, paused)
			original := f.bundle("1.9.9", healthy)
			f.ok("init", original)
			before := f.current()
			f.reject("init", original, "already initialized")
			f.reject("apply", f.bundle("1.10.0", "#!/bin/sh\nexit 1\n"), "failed config")
			f.reject("apply", f.bundle("1.10.0", "#!/bin/sh\necho '{} '"), "failed config")
			candidate := f.bundle("1.10.0", healthy+"# v2")
			check := f.ok("check", candidate)
			if check.Candidate.Version != "1.10.0" || f.current() != before {
				t.Fatal("preflight or failed probe switched release")
			}
			after := f.ok("apply", candidate)
			if f.current() == before || after.Previous != before || after.Paused != paused {
				t.Fatal(after)
			}
			f.reject("apply", candidate, "newer")
			f.reject("rollback", "1.9.9", "wrong current")
			must(t, os.Remove(after.Executable))
			restored := f.ok("rollback", "1.10.0")
			if f.current() != before || restored.Paused != paused || restored.Current.Version != "1.9.9" {
				t.Fatal(restored)
			}
			f.reject("rollback", "1.10.0", "wrong current")
			w, err := worker.Open(t.Context(), f.c, worker.Ports{})
			must(t, err)
			defer w.Close()
			if w.Status().Paused != paused {
				t.Fatal("pause changed on restart")
			}
		})
	}
}

func TestBadReleasesNeverSwitch(t *testing.T) {
	f := setup(t, false)
	f.ok("init", f.bundle("1.0.0", healthy))
	before := f.current()
	for _, v := range []string{"0.9.0", "1.0.0", "1.02.0", "2.0", "2.0.0-beta", "4294967296.0.0"} {
		f.reject("apply", f.bundle(v, healthy), "")
	}
	for _, change := range []func(*Manifest){
		func(m *Manifest) { m.Product = "other" }, func(m *Manifest) { m.API++ },
		func(m *Manifest) { m.GOOS = "elsewhere" }, func(m *Manifest) { m.GOARCH = "other" },
	} {
		f.reject("apply", f.bundle("2.0.0", healthy, change), "incompatible")
	}
	bad := f.bundle("2.0.0", healthy)
	file := filepath.Join(bad, binaryName)
	must(t, os.WriteFile(file, []byte("altered"), 0600))
	f.reject("apply", bad, "SHA-256")
	must(t, os.Remove(file))
	must(t, os.Symlink(filepath.Join(f.root, before, binaryName), file))
	f.reject("apply", bad, "")
	path := filepath.Join(bad, "release.json")
	var r Release
	must(t, readJSON(path, &r))
	r.Manifest.Version = "3.0.0"
	must(t, writeJSON(path, r))
	f.reject("apply", bad, "signature")
	_, other, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	f.key = other
	f.reject("apply", f.bundle("2.0.0", healthy), "signature")
	if f.current() != before {
		t.Fatal("switched to rejected release")
	}
}

func TestMaintenanceExclusion(t *testing.T) {
	f := setup(t, true)
	orig := f.bundle("1.0.0", healthy)
	w, err := worker.Open(t.Context(), f.c, worker.Ports{})
	must(t, err)
	_, err = f.run("init", orig)
	w.Close()
	if !errors.Is(err, worker.ErrBusy) {
		t.Fatal(err)
	}
	f.ok("init", orig)
	before := f.current()
	candidate := f.bundle("2.0.0", healthy)
	db, err := sql.Open("sqlite", filepath.Join(f.c.Worker.DataDir, "state.db"))
	must(t, err)
	defer db.Close()
	for _, stage := range []string{"claim", "registering", "running", "verifying", "finishing", "unrecognized"} {
		_, err = db.Exec("UPDATE checkpoint SET data=json_set(data,'$.Attempts',json_array(json_object('Stage',?)))", stage)
		must(t, err)
		if _, err = f.run("apply", candidate); !errors.Is(err, ErrActive) {
			t.Fatal(stage, err)
		}
	}
	_, err = db.Exec("UPDATE checkpoint SET data=json_remove(data,'$.Attempts')")
	must(t, err)
	f.reject("apply", candidate, "checkpoint")
	if f.current() != before {
		t.Fatal("switched while busy")
	}
}

func TestModulesGateBothDirections(t *testing.T) {
	f := setup(t, false)
	f.ok("init", f.bundle("1.0.0", healthy))
	path := filepath.Join(t.TempDir(), "module.json")
	m := Module{"lint", "3.2.1", 1, "1.0.0", "2.0.0", []string{"lint"}, []string{"read"}, []string{"offline"}}
	must(t, writeJSON(path, m))
	f.ok("add", path)
	f.reject("add", path, "duplicate")
	next := f.bundle("2.0.0", healthy)
	f.reject("check", next, "incompatible")
	f.reject("apply", next, "incompatible")
	if got := f.ok("list", "").Modules; len(got) != 1 || got[0].Restrictions[0] != "offline" {
		t.Fatal(got)
	}
	f.ok("remove", "lint")
	f.ok("apply", next)
	m.MinWorker = "2.0.0"
	m.MaxWorkerExclusive = "3.0.0"
	must(t, writeJSON(path, m))
	f.ok("add", path)
	f.reject("rollback", "2.0.0", "incompatible")
	f.ok("remove", "lint")
	m.ID = "tasks"
	must(t, writeJSON(path, m))
	f.reject("add", path, "reserved")
	before := f.current()
	previous := f.ok("status", "").Previous
	must(t, os.Remove(filepath.Join(f.root, previous, binaryName)))
	f.reject("rollback", "2.0.0", "")
	if f.current() != before {
		t.Fatal("damaged prior version restored")
	}
}

// Hold the candidate between staging and commit. Both Worker.Open and an
// independent maintenance client must see the same exclusive owner.
func TestCancelledProbeFencesAdmission(t *testing.T) {
	f := setup(t, false)
	f.ok("init", f.bundle("1.0.0", healthy))
	before := f.current()
	candidate := f.bundle("1.1.0", "#!/bin/sh\n: > ready\nexec /bin/sleep 30\n")
	f.ok("check", candidate)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := Run(ctx, Request{Config: f.path, Action: "apply", Argument: candidate})
		done <- err
	}()
	for {
		ready, err := filepath.Glob(filepath.Join(f.root, "release-*", "ready"))
		must(t, err)
		if len(ready) == 1 {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("probe ended prematurely: %v", err)
		case <-ctx.Done():
			t.Fatal("probe did not start")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if f.current() != before {
		t.Fatal("unconfirmed release visible")
	}
	w, err := worker.Open(t.Context(), f.c, worker.Ports{})
	if w != nil {
		w.Close()
	}
	if !errors.Is(err, worker.ErrBusy) {
		t.Errorf("concurrent Worker.Open: %v", err)
	}
	if _, err = f.run("status", ""); !errors.Is(err, worker.ErrBusy) {
		t.Errorf("concurrent maintenance: %v", err)
	}
	cancel()
	if err := <-done; err == nil {
		t.Fatal("cancelled probe committed")
	}
	if f.current() != before || f.ok("status", "").Current.Version != "1.0.0" {
		t.Fatal("previous release lost")
	}
}

func TestRefusesUntrustedSlotAndMalformedRegistry(t *testing.T) {
	f := setup(t, false)
	f.ok("init", f.bundle("1.0.0", healthy))
	root := f.root
	current := f.current()
	path := filepath.Join(root, "modules.json")
	must(t, os.WriteFile(path, []byte("null"), 0600))
	f.reject("apply", f.bundle("1.1.0", healthy), "modules")
	must(t, writeJSON(path, []Module{}))
	path = filepath.Join(root, current, "slot.json")
	var s slot
	must(t, readJSON(path, &s))
	_, other, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	s.Release.Signature = ed25519.Sign(other, s.Release.Manifest.SigningBytes())
	must(t, writeJSON(path, s))
	f.reject("status", "", "signature")
	if err := os.Remove(filepath.Join(root, "current")); err != nil {
		t.Fatal(err)
	}
	must(t, os.Symlink("../release-123", filepath.Join(root, "current")))
	f.reject("status", "", "pointer")
}

func TestChangedCandidateCannotCommit(t *testing.T) {
	f := setup(t, true)
	f.ok("init", f.bundle("1.0.0", healthy))
	before := f.current()
	// The fixture returns a valid response while damaging its own staging area.
	f.reject("apply", f.bundle("1.0.1", healthy+"\n: > slot.json\n"), "")
	if f.current() != before || !f.ok("status", "").Paused {
		t.Fatal("damaged slot published")
	}
	candidate := f.bundle("1.0.1", healthy)
	path := filepath.Join(candidate, "release.json")
	data, err := os.ReadFile(path)
	must(t, err)
	duplicate := strings.Replace(string(data), `"api":1`, `"api":2,"api":1`, 1)
	must(t, os.WriteFile(path, []byte(duplicate), 0600))
	f.reject("check", candidate, "canonical")
}

// Simulate an exited Contractor on a stopped, temporary profile. Hold the
// attempt for reconciliation so starting the Worker cannot advance it.
func (f *fixture) endedAttempt(stage, status string) {
	f.t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(f.c.Worker.DataDir, "state.db"))
	must(f.t, err)
	defer db.Close()
	_, err = db.Exec(`UPDATE checkpoint SET data=json_set(data,'$.Attempts',json_array(
		json_object('Stage','absent'),
		json_object('Stage',?, 'Status',?, 'Ended',?, 'Rechecks',8))) WHERE id=1`,
		stage, status, time.Now().UTC().Format(time.RFC3339Nano))
	must(f.t, err)
}
