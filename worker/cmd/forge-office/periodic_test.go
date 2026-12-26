package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"forge.local/worker/office"
)

func readExample(t *testing.T, name string, into any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("../../office", name))
	if err != nil {
		t.Fatal(err)
	}
	if err = decode(bytes.NewReader(data), into, 1<<20); err != nil {
		t.Fatal(err)
	}
}

func replaceConfig(t *testing.T, path string, value any) {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path+".next", data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(path+".next", path); err != nil {
		t.Fatal(err)
	}
}

type tickOutput func([]byte)

func (f tickOutput) Write(b []byte) (int, error) {
	f(b)
	return len(b), nil
}

func TestPeriodicLoopReloadAndRevoke(t *testing.T) {
	dir := t.TempDir()
	path, cfg := filepath.Join(dir, "plan.json"), filepath.Join(dir, "roster.json")
	var roster office.Config
	var plan operatorPlan
	readExample(t, "example.json", &roster)
	readExample(t, "periodic.example.json", &plan)
	uid := os.Geteuid()
	plan.UID = &uid
	tasks := plan.Periodic
	plan.Periodic = tasks[:1]
	replaceConfig(t, path, plan)
	replaceConfig(t, cfg, roster)
	args := []string{"-dir", filepath.Join(dir, "office"), "-actor", plan.Supervisor, "-config", cfg, "-dispatch", path}
	var stored bytes.Buffer
	if err := run(append(args, "-cache-put", "cache"), strings.NewReader("disposable"), &stored); err != nil {
		t.Fatal(err)
	}
	var key struct {
		SHA256 string `json:"sha256"`
	}
	if err := json.Unmarshal(stored.Bytes(), &key); err != nil {
		t.Fatal(err)
	}
	object := filepath.Join(dir, "office", "cache", "site", "cache", key.SHA256)
	ticks := 0
	// Each complete response is a boundary between passes. Replace the
	// trusted files synchronously and let the next real timer read them.
	out := tickOutput(func(data []byte) {
		var r office.DispatchResult
		if err := json.Unmarshal(data, &r); err != nil {
			t.Fatal(err)
		}
		ticks++
		if ticks <= 2 && (len(r.Periodic) != 1 || len(r.Submitted) != 1 || r.Periodic[0] != r.Submitted[0]) {
			t.Fatal(ticks, r)
		}
		switch ticks {
		case 1:
			if _, err := os.Stat(object); err != nil {
				t.Fatal(err)
			}
			plan.Periodic = tasks
			replaceConfig(t, path, plan)
		case 2:
			if _, err := os.Stat(object); !os.IsNotExist(err) {
				t.Fatal("plan not reloaded", err)
			}
			plan.Periodic[1].EverySeconds = 60
			replaceConfig(t, path, plan)
		case 3:
			if len(r.Periodic)+len(r.Submitted)+len(r.Unknown) != 0 {
				t.Fatal("duplicate", r)
			}
			delete(roster.Policies, "site")
			replaceConfig(t, cfg, roster)
		default:
			t.Fatal("continued after revocation")
		}
	})
	err := run(append(args, "-interval", "1s"), nil, out)
	if !errors.Is(err, office.ErrDenied) || ticks != 3 {
		t.Fatal(ticks, err)
	}
}

func TestPeriodicRejectUnsafeCLI(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "plan.json")
	marker := filepath.Join(dir, "executed")
	args := []string{"-dir", filepath.Join(dir, "office"), "-actor", "supervisor", "-config", "../../office/example.json", "-dispatch", path}
	for _, tc := range []struct{ field, value string }{
		{"command", "touch " + marker}, {"adapter", "sh"}, {"destination", "staging"}, {"action", "approve"}, {"kind", "delivery"}, {"kind", "review"},
	} {
		t.Run(tc.field+"-"+strings.Fields(tc.value)[0], func(t *testing.T) {
			var plan map[string]any
			readExample(t, "periodic.example.json", &plan)
			plan["uid"] = os.Geteuid()
			plan["periodic"].([]any)[1].(map[string]any)[tc.field] = tc.value
			replaceConfig(t, path, plan)
			err := run(args, nil, io.Discard)
			if !errors.Is(err, office.ErrInvalid) && !errors.Is(err, office.ErrDenied) {
				t.Fatal(err)
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatal("arbitrary command ran", err)
			}
		})
	}
}
