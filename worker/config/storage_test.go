package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAdmissionStorageConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "worker.yaml")
	load := func(policy string) (Config, error) {
		data := strings.Replace(string(defaults), "  id: home", "  id: home\n  admission: "+policy, 1)
		if e := os.WriteFile(path, []byte(data), 0600); e != nil {
			t.Fatal(e)
		}
		return Load(path)
	}
	cfg, e := load("{minFreeMiB: 1, maxStateMiB: 32, maxHistoryMiB: 1024}")
	if e != nil || cfg.Worker.Admission == nil || cfg.Worker.Admission.MaxHistoryMiB != 1024 || cfg.Worker.Admission.MaxStateMiB != 32 {
		t.Fatal(e)
	}
	for _, v := range []string{"{maxStateMiB: 1}", "{minFreeMiB: 1, maxHistoryMiB: 0}", "{minFreeMiB: 1, maxStateMiB: -1}", "{minFreeMiB: 1, maxHistoryMiB: 1.5}", "{minFreeMiB: 1, maxStateMiB: 2147483648}"} {
		if _, e := load(v); e == nil {
			t.Fatal("accepted", v)
		}
	}
}
