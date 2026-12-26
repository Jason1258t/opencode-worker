package install

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"forge.local/worker/gitremote"
	"forge.local/worker/projectprofile"
)

func TestRemoteBindingThroughoutRevision(t *testing.T) {
	t.Setenv("FS_GITHUB_POLICY", "") // force lookup to stop before any credential or network access
	root := filepath.Join(t.TempDir(), "example")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Mkdir(root, 0700))
	b := gitremote.Binding{Project: "example", AccessID: "selected", Repository: "https://github.com/acme/demo.git", Base: "main", Head: "forge/example", Initial: strings.Repeat("a", 40)}
	receipt, err := json.Marshal(map[string]any{"Profile": map[string]string{"projectId": b.Project, "accessId": b.AccessID, "repository": b.Repository, "branch": b.Base, "remoteBranch": b.Head, "commit": b.Initial}})
	must(err)
	cfg, err := json.Marshal(map[string]string{"projectId": b.Project, "repository": filepath.Join(root, "repo"), "commit": b.Initial})
	must(err)
	must(New(root, root, b, receipt, cfg))
	check := func(expected error) {
		t.Helper()
		_, err := gitremote.Run(t.Context(), "branch", b.Project, filepath.Join(root, "work.git"), b.Head, b.Initial, strings.Repeat("b", 40), false)
		if expected != nil && !errors.Is(err, expected) || expected == nil && (err == nil || errors.Is(err, gitremote.ErrConflict)) {
			t.Fatalf("binding check: %v", err)
		}
	}
	check(gitremote.ErrConflict)
	p, err := projectprofile.Pending(root)
	must(err)
	must(p.Activate())
	check(nil)
	selected, err := projectprofile.Open(root)
	must(err)
	other := b
	other.AccessID = "replacement"
	if _, err := Edit(selected, other, receipt, cfg); !errors.Is(err, projectprofile.ErrInvalid) {
		t.Fatal("changed access accepted")
	}
	update, err := Edit(selected, b, receipt, cfg)
	must(err)
	defer update.Close()
	must(update.Activate())
	check(nil)
	current, err := projectprofile.Open(root)
	must(err)
	must(os.WriteFile(filepath.Join(current.Directory(), "github.json"), []byte("{}"), 0600))
	check(gitremote.ErrConflict)
}
