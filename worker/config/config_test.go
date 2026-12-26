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
		if _, _, e = c.Doctor(false); e == nil || !strings.Contains(e.Error(), "s3") || strings.Contains(e.Error(), "PRIVATE-VALUE") {
			t.Fatal(e)
		}
		if _, e = os.Stat(c.Worker.DataDir); !os.IsNotExist(e) {
			t.Fatal("side effect")
		}
	}
}

func TestDemoRequiresExplicitExclusiveProfile(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_PROJECTS_DIR", "")
	path := filepath.Join(dir, "worker.yaml")
	if err = Init(path); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil || c.DemoEnabled() || c.Registry()[3].Health != "unavailable" {
		t.Fatal("demo active by default", err)
	}
	data := bytes.Replace(defaults, []byte("modules: []"), []byte("modules: [{id: demo, enabled: true, configFile: demo.yaml}]"), 1)
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "demo.yaml"), []byte("version: 1\ndurationMs: 1800\n"), 0600); err != nil {
		t.Fatal(err)
	}
	c, err = Load(path)
	if err != nil || !c.DemoEnabled() || c.Registry()[3].Health != "ready" {
		t.Fatal("explicit demo unavailable", err)
	}
	t.Setenv("FS_PROJECTS_DIR", dir)
	if _, _, err = c.Doctor(false); c.DemoEnabled() || err == nil || !strings.Contains(err.Error(), "demo") {
		t.Fatal("mixed execution modes accepted", err)
	}
}
