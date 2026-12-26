package snapshot

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestConcurrentWarning(t *testing.T) {
	path := filepath.Join(t.TempDir(), "summary.json")
	if gap, err := Incomplete(path); gap || err != nil {
		t.Fatal(gap, err)
	}
	var writers sync.WaitGroup
	for range 16 {
		writers.Go(func() {
			if err := MarkIncomplete(path); err != nil {
				t.Error(err)
			}
		})
	}
	writers.Wait()
	if gap, err := Incomplete(path); !gap || err != nil {
		t.Fatal(gap, err)
	}
	if fi, err := os.Stat(path + ".incomplete"); err != nil || fi.Size() != 0 || fi.Mode().Perm()&0077 != 0 {
		t.Fatal(fi, err)
	}
}

func TestNoMarkerTraversal(t *testing.T) {
	path := filepath.Join(t.TempDir(), "summary.json")
	target := path + ".secret"
	if err := os.Symlink(target, path+".incomplete"); err != nil {
		t.Fatal(err)
	}
	if err := MarkIncomplete(path); err != nil {
		t.Fatal(err)
	}
	if gap, err := Incomplete(path); !gap || err != nil {
		t.Fatal(gap, err)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("marker followed symlink", err)
	}
}
