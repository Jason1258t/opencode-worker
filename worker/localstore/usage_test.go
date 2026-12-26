package localstore

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBudgetCountsSQLiteFiles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.db")
	if _, err := SQLiteBytes(path); err == nil {
		t.Fatal("missing database")
	}
	for i, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		if err := os.WriteFile(path+suffix, []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
		if n, err := SQLiteBytes(path); err != nil || n != int64(i+1)*4 {
			t.Fatal(n, err)
		}
	}
}
