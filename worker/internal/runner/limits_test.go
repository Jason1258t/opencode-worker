package runner

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceCount(t *testing.T) {
	root := t.TempDir()
	if os.WriteFile(filepath.Join(root, "a"), []byte("123"), 0600) != nil || os.Mkdir(filepath.Join(root, "inner"), 0700) != nil || os.WriteFile(filepath.Join(root, "inner", "b"), []byte("45"), 0600) != nil || os.Symlink("/", filepath.Join(root, "link")) != nil {
		t.Fatal("fixture")
	}
	if !withinWorkspace(root, 5) || withinWorkspace(root, 4) {
		t.Fatal("incorrect workspace budget")
	}
}
func TestNoUnlimitedFallback(t *testing.T) {
	result := RunLimited(t.Context(), t.TempDir(), &Limits{}, func(context.Context) Result { t.Fatal("missing process journal"); return Result{} })
	if result.Reason != "resource_limit" {
		t.Fatal(result.Reason)
	}
}
