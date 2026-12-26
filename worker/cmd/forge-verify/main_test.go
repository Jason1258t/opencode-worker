package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func put(t *testing.T, name, content string) {
	t.Helper()
	if err := os.WriteFile(name, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestStatic(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("PYTHONPATH", ".")
	t.Setenv("PATH", ".")
	put(t, "sitecustomize.py", "open('ran','w')")
	put(t, "good.py", "open('ran','w')\nraise SystemExit(1)")
	put(t, "bad.py", "if:")
	put(t, "good.json", `[{"x":1e999},{"x":"a"}]`)
	put(t, "bad.json", `{"x":[{"u":1,"\u0075":2}]}`)
	for _, args := range []string{"-check python-syntax -path good.py", "-check json -path good.json"} {
		if err := verify(t.Context(), strings.Fields(args)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat("ran"); !os.IsNotExist(err) {
		t.Fatal("executed checkout code")
	}
	for _, args := range []string{"", "-check json", "-path good.py", "-check json -path good.json extra", "-check bad -check json -path good.json", "-check python-unittest -path good.py", "-check python-syntax -path good.py -path bad.py", "-check json -path bad.json", "-check other -path good.py"} {
		if verify(t.Context(), strings.Fields(args)) == nil {
			t.Errorf("accepted %q", args)
		}
	}
	for _, raw := range []string{"", "\xff", "\"\xff\"", "true false", "[1,]", "{", "{\"a\":1,}", "null !", "NaN"} {
		if validJSON([]byte(raw)) {
			t.Errorf("accepted %q", raw)
		}
	}
}

func TestInputs(t *testing.T) {
	outside := t.TempDir()
	put(t, filepath.Join(outside, "out.json"), "true")
	t.Chdir(t.TempDir())
	if err := os.Symlink(outside, "dir"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("dir/out.json", "file"); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(outside, "out.json"), "hard"); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo("pipe", 0600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"dir/out.json", "file", "hard", "pipe", "dir", "missing", "../out.json", "./file", outside + "/out.json", "x/../hard", ""} {
		if verify(t.Context(), []string{"-check", "json", "-path", p}) == nil {
			t.Errorf("accepted %q", p)
		}
	}
}

func requireSandbox(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "linux" && os.Getenv("FORGE_TEST_ISOLATE") != "1" {
		cmd := exec.Command("/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib", "--symlink", "usr/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64", "--", "/usr/bin/true")
		if cmd.Run() != nil {
			t.Skip("Linux sandbox unavailable")
		}
	}
}

func TestDeployLinuxUnits(t *testing.T) {
	requireSandbox(t)
	src, err := filepath.Abs("../../../deploy/linux")
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())
	if err := os.MkdirAll("deploy/linux", 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"test_units.py", "units.sh"} {
		data, err := os.ReadFile(filepath.Join(src, name))
		if err != nil {
			t.Fatal(err)
		}
		put(t, "deploy/linux/"+name, string(data))
	}
	if err := verify(t.Context(), []string{"-check", "python-unittest", "-path", "deploy/linux/test_units.py"}); err != nil {
		t.Fatal(err)
	}
}

const passing = `import unittest
class Test(unittest.TestCase):
 def test_ok(self):
  self.assertTrue(True)
`

func TestUnit(t *testing.T) {
	requireSandbox(t)
	outside := filepath.Join(t.TempDir(), "private")
	put(t, outside, "private")
	t.Chdir(t.TempDir())
	t.Setenv("SECRET_VALUE", "secret")
	t.Setenv("PATH", ".")
	put(t, ".env", "secret")
	put(t, "test_ok.py", passing+"\nif __name__ == '__main__': unittest.main()\n")
	put(t, "test_probe.py", fmt.Sprintf(`import os, socket, unittest, tempfile, subprocess, sys
from pathlib import Path
class Probe(unittest.TestCase):
 def test_restrictions(self):
  self.assertTrue(sys.flags.isolated and sys.dont_write_bytecode)
  self.assertNotIn("SECRET_VALUE",os.environ)
  self.assertFalse(Path(".env").exists())
  with self.assertRaises(OSError): Path(%q).read_bytes()
  with self.assertRaises(OSError): Path("written").write_bytes(b"test")
  with self.assertRaises(PermissionError):
   with socket.socket() as sock: sock.bind(("127.0.0.1", 0))
  with tempfile.TemporaryDirectory() as d:
   Path(d,"test").write_text("ok")
  for tool in ["git","bash","python3"]:
   subprocess.run([tool,"--version"],check=True)
`, outside))
	args := []string{"-check", "python-unittest", "-path", "test_ok.py", "-path", "test_probe.py"}
	if err := verify(t.Context(), args); err != nil {
		t.Fatal(err)
	}
	for _, src := range []string{"", "print('Ran 2 tests\\nOK')", "import sys; sys.exit(0)", "import os; os._exit(0)", "import unittest; unittest.main()", strings.Replace(passing, "True(True)", "True(False)", 1), strings.Replace(passing, "self.assertTrue(True)", "self.skipTest('no')", 1), passing + "\nunittest.main(exit=False)\nraise SystemExit(1)", passing + "\nraise RuntimeError('failed')"} {
		put(t, "test_probe.py", src)
		if err := verify(t.Context(), args); err == nil {
			t.Errorf("accepted %q", src)
		}
	}
	put(t, "test_probe.py", "import time; time.sleep(10)")
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	if err := verify(ctx, args); err == nil || ctx.Err() == nil {
		t.Fatal("expected deadline failure", err)
	}
}

func TestSandboxRefusal(t *testing.T) {
	// Missing entry point must not fall back to directly executing the test.
	dir := t.TempDir()
	put(t, filepath.Join(dir, "test_ok.py"), passing)
	if err := runTest(t.Context(), dir, filepath.Join(dir, "absent.py"), "test_ok.py"); err == nil {
		t.Fatal("missing entry point accepted")
	}
}

func TestSnapshotRefusesLinks(t *testing.T) {
	src := t.TempDir()
	put(t, filepath.Join(src, "test_ok.py"), passing)
	if err := os.Symlink("test_ok.py", filepath.Join(src, "linked.py")); err != nil {
		t.Fatal(err)
	}
	t.Chdir(src)
	if err := verify(t.Context(), []string{"-check", "python-unittest", "-path", "test_ok.py"}); err == nil || !strings.Contains(err.Error(), "snapshot") {
		t.Fatal("expected snapshot rejection", err)
	}
}

func TestText(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, src := range []string{"", "no newline", "\x00\n", "<<<<<<< HEAD\n", "\xff\n", "\n", "hello\n"} {
		put(t, "source.txt", src)
		err := verify(t.Context(), []string{"-check", "text", "-path", "source.txt"})
		if (err == nil) != (src == "hello\n") {
			t.Fatal(src, err)
		}
	}
}

func TestUnitImportsSnapshot(t *testing.T) {
	requireSandbox(t)
	t.Chdir(t.TempDir())
	t.Setenv("PYTHONPATH", t.TempDir())
	put(t, "project_lib.py", "answer = 42\n")
	put(t, "fractions.py", "raise RuntimeError('stdlib shadowed')\n")
	put(t, "test_imports.py", `import pathlib, unittest, sys
from fractions import Fraction
from project_lib import answer
class ReadCopy(unittest.TestCase):
 def test_value(self):
  self.assertTrue(sys.flags.isolated)
  self.assertEqual(answer, Fraction(84, 2))
  self.assertEqual(pathlib.Path(sys.modules["project_lib"].__file__).parent, pathlib.Path.cwd())
  with self.assertRaises(OSError):
   pathlib.Path("project_lib.py").write_text("answer = 0")
`)
	args := []string{"-check", "python-unittest", "-path", "test_imports.py"}
	if err := verify(t.Context(), args); err != nil {
		t.Fatal(err)
	}
	put(t, "project_lib.py", "answer = 41\n")
	if err := verify(t.Context(), args); err == nil {
		t.Fatal("wrong project result accepted")
	}
}
