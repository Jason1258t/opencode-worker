package lifecycle

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSystemdIdentity(t *testing.T) {
	dir := t.TempDir()
	proc := filepath.Join(dir, "42")
	must(t, os.Mkdir(proc, 0700))
	exe := filepath.Join(dir, binaryName)
	profile := filepath.Join(dir, "worker.yaml")
	must(t, os.WriteFile(exe, []byte("fixture"), 0500))
	must(t, os.Symlink(exe, filepath.Join(proc, "exe")))
	must(t, os.WriteFile(filepath.Join(proc, "cmdline"), []byte(exe+"\x00--config\x00"+profile+"\x00serve\x00"), 0600))
	const running = "MainPID=42\nLoadState=loaded\nActiveState=active"
	if pid, err := systemdPID(running, dir, exe, profile); err != nil || pid != 42 {
		t.Fatal(pid, err)
	}
	if _, err := systemdPID(running, dir, exe, "other"); err == nil {
		t.Fatal("accepted different profile")
	}
	if pid, err := systemdPID("MainPID=0\nLoadState=loaded\nActiveState=inactive", dir, exe, profile); err != nil || pid != 0 {
		t.Fatal(pid, err)
	}
	for _, out := range []string{"", "MainPID=0\nLoadState=loaded\nActiveState=activating", "MainPID=0\nLoadState=not-found\nActiveState=inactive"} {
		if _, err := systemdPID(out, dir, exe, profile); err == nil {
			t.Fatal("unknown unit treated as stopped")
		}
	}
	other := filepath.Join(dir, "another")
	must(t, os.WriteFile(other, []byte("fixture"), 0500))
	if _, err := systemdPID(running, dir, other, profile); err == nil {
		t.Fatal("accepted wrong executable inode")
	}
	for _, unit := range []string{"", "--help.service", "*.service", "example.timer", "a/b.service"} {
		if unitName.MatchString(unit) {
			t.Fatal(unit)
		}
	}
}
