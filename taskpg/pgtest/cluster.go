// Package pgtest creates disposable local PostgreSQL servers for integration tests.
package pgtest

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Each test owns a new server reachable only via a private Unix socket.
// Never consume an existing database or an ambient test DSN.
func Cluster(t *testing.T) string {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("initdb needs an unprivileged user")
	}
	for _, bin := range []string{"pg_ctl", "initdb"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("requires local PostgreSQL binaries")
		}
	}
	dir, err := os.MkdirTemp("/tmp", "forgepg-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	data := filepath.Join(dir, "data")
	run := func(name string, args ...string) {
		t.Helper()
		cmd := exec.Command(name, args...)
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C"}
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v %s", err, output)
		}
	}
	run("initdb", "-D", data, "-U", "admin", "--auth-local=trust", "--auth-host=reject", "-E", "UTF8", "--no-locale", "--no-sync")
	run("pg_ctl", "-D", data, "-w", "-t", "10", "-l", filepath.Join(dir, "server.log"), "-o", "-F -c listen_addresses='' -k "+dir, "start")
	t.Cleanup(func() { run("pg_ctl", "-D", data, "-w", "-m", "immediate", "stop") })
	dsn := "host=" + dir + " port=5432 dbname=postgres sslmode=disable user=admin"
	return dsn
}
