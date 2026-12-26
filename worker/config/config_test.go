package config

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProfiles(t *testing.T) {
	for file, data := range map[string][]byte{"config.schema.json": spec, "local.yaml": defaults} {
		source, e := os.ReadFile("../../contracts/worker/v1/" + file)
		if e != nil || !bytes.Equal(source, data) {
			t.Fatal("run sh generate.sh", file, e)
		}
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "worker.yaml")
	t.Setenv("FS_CONFIG", path)
	if selected, _ := Path(""); selected != path {
		t.Fatal(selected)
	}
	if selected, _ := Path("/explicit"); selected != "/explicit" {
		t.Fatal(selected)
	}
	for _, bad := range []string{"  id: home\n  id: home", "  id: !bad home", "  id: home\n  unexpected: x", "  true: home", "  id: $(echo)", "  id: &id home", "  id: home\n---", "  id: home\n  other: .nan"} {
		data := strings.Replace(string(defaults), "  id: home", bad, 1)
		if e := os.WriteFile(path, []byte(data), 0600); e != nil {
			t.Fatal(e)
		}
		if _, e := Load(path); e == nil {
			t.Fatal("accepted", bad)
		}
	}
	data, e := os.ReadFile("../../contracts/worker/v1/connected.yaml")
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("FS_WORKER_DB", "PRIVATE-VALUE")
	for _, v := range []string{string(data), strings.Replace(string(data), ":443", ":65536", 1), strings.Replace(string(data), "postgres", "missing", 1)} {
		if e = os.WriteFile(path, []byte(v), 0600); e != nil {
			t.Fatal(e)
		}
		c, e := Load(path)
		if v != string(data) {
			if e == nil {
				t.Fatal("invalid port or driver")
			}
			continue
		}
		if e != nil {
			t.Fatal(e)
		}
		if _, _, e = c.Doctor(false); e == nil || !strings.Contains(e.Error(), "postgres") || strings.Contains(e.Error(), "PRIVATE-VALUE") {
			t.Fatal(e)
		}
		if _, e = os.Stat(c.Worker.DataDir); !os.IsNotExist(e) {
			t.Fatal("side effect")
		}
	}
}
