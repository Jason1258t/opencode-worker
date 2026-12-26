package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"forge.local/worker/office"
)

func TestLedgerRejectsMissingOrUnsafeConfig(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	const sentinel = "private-fixture-do-not-log"
	for _, tc := range []struct{ name, value string }{
		{"", ""}, {"FS_OFFICE_MISSING_FIXTURE", ""}, {"FS_OFFICE_MISSING_FIXTURE", "  "}, {"postgres://" + sentinel, ""},
		{"FS_OFFICE_MISSING_FIXTURE", "postgres://user:" + sentinel + "@%zz"},
	} {
		t.Setenv("FS_OFFICE_MISSING_FIXTURE", tc.value)
		args := []string{"-dir", dir, "-config", "../../office/example.json", "-actor", "alice", "-office-dsn-env", tc.name}
		var out bytes.Buffer
		err := run(args, strings.NewReader(`{"project":"site","action":"inbox"}`), &out)
		if err == nil || out.Len() != 0 || strings.Contains(err.Error(), sentinel) {
			t.Fatal("ledger did not fail closed")
		}
		if _, e := os.Stat(filepath.Join(dir, "office.db")); !os.IsNotExist(e) {
			t.Fatal("SQLite fallback")
		}
	}
	// PostgreSQL diagnostics must not leak on writes either.
	db := ledger{postgres: true}
	for _, tc := range []struct{ err, want error }{
		{errors.New(sentinel), errOfficeDB},
		{fmt.Errorf("%s: %w", sentinel, office.ErrDenied), office.ErrDenied},
	} {
		if db.safe(tc.err) != tc.want {
			t.Fatal("unexpected disclosure")
		}
	}
}

func TestDispatchRejectsPostgresFailure(t *testing.T) {
	dir := t.TempDir()
	plan := filepath.Join(dir, "plan.json")
	if err := os.WriteFile(plan, []byte(fmt.Sprintf(`{"uid":%d,"project":"site","supervisor":"supervisor","bindings":[]}`, os.Geteuid())), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_OFFICE_UNAVAILABLE", "postgres://private-fixture@%zz")
	for _, extra := range [][]string{nil, {"-cache-put", "cache"}} {
		var out bytes.Buffer
		args := []string{"-dir", dir, "-config", "../../office/example.json", "-actor", "supervisor", "-dispatch", plan, "-office-dsn-env", "FS_OFFICE_UNAVAILABLE"}
		err := run(append(args, extra...), strings.NewReader("cache"), &out)
		if err == nil || out.Len() != 0 || strings.Contains(err.Error(), "private-fixture") {
			t.Fatal("unexpected output")
		}
		if _, e := os.Stat(filepath.Join(dir, "office.db")); !os.IsNotExist(e) {
			t.Fatal("SQLite fallback")
		}
	}
}
