package main

import (
	"os"
	"os/exec"
	"testing"

	"golang.org/x/sys/unix"
)

func TestSandboxHelpers(t *testing.T) {
	// Keep the process-wide subreaper away from other tests.
	if os.Getenv("FORGE_HELPER_TEST_CHILD") != "1" {
		c := exec.Command(os.Args[0], "-test.run=^TestSandboxHelpers$")
		c.Env = append(os.Environ(), "FORGE_HELPER_TEST_CHILD=1")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return
	}
	if err := adoptSandboxHelpers(); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		script  string
		success bool
	}{
		{"os._exit(0)", true}, {"os._exit(2)", false}, {"os.kill(os.getpid(),9)", false},
	} {
		// The intermediate process observes exit without reaping its child,
		// then leaves the zombie to the CLI, just like bubblewrap's setup helper.
		cmd := exec.Command("/usr/bin/python3", "-ISB", "-c", "import os\npid=os.fork()\nif pid==0: "+tc.script+"\nos.waitid(os.P_PID,pid,os.WEXITED|os.WNOWAIT)")
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		if err := collectSandboxHelpers(); (err == nil) != tc.success {
			t.Fatalf("%s: %v", tc.script, err)
		}
		if pid, e := unix.Wait4(-1, nil, unix.WNOHANG|unix.WALL, nil); e != unix.ECHILD {
			t.Fatalf("unreaped helper %d: %v", pid, e)
		}
	}
	live := exec.Command("/usr/bin/sleep", "30")
	if err := live.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = live.Process.Kill(); _ = live.Wait() }()
	if collectSandboxHelpers() == nil {
		t.Fatal("live child accepted")
	}
}
