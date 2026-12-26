package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAttemptLimits(t *testing.T) {
	path := filepath.Join(t.TempDir(), "worker.yaml")
	load := func(v string) (Config, error) {
		data := strings.Replace(string(defaults), "  id: home", "  id: home\n  attemptLimits: "+v, 1)
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		return Load(path)
	}
	good := "{cpuPercent: 75, memoryMiB: 512, tasks: 64, fileMiB: 32, workspaceMiB: 256}"
	c, err := load(good)
	if err != nil || c.Worker.AttemptLimits == nil || *c.Worker.AttemptLimits != (AttemptLimits{CPUPercent: 75, MemoryMiB: 512, Tasks: 64, FileMiB: 32, WorkspaceMiB: 256}) {
		t.Fatal(err)
	}
	for _, bad := range []string{"{}", strings.Replace(good, "75", "0", 1), strings.Replace(good, "256", "16", 1), strings.Replace(good, "64", "-1", 1), strings.Replace(good, "tasks", "controller", 1)} {
		if _, err := load(bad); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}
