package harness

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func nodeFixture(t *testing.T) (Config, string) {
	t.Helper()
	root := t.TempDir()
	c := Config{ID: "deepseek", Model: "fixture", Format: chat, APIKey: "private-local-token", Dir: t.TempDir(), Binary: filepath.Join(root, "dsh"), BaseURL: "http://127.0.0.1:1234/v1", Isolate: true}
	if err := os.WriteFile(c.Binary, []byte(dshLauncher), 0700); err != nil {
		t.Fatal(err)
	}
	entry := filepath.Join(root, "node_modules/@deepseek-ai/dsh/lib/bin.js")
	if err := os.MkdirAll(filepath.Dir(entry), 0700); err != nil {
		t.Fatal(err)
	}
	return c, entry
}

func TestNodeRejectsLinkedEntry(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("requires macOS")
	}
	c, entry := nodeFixture(t)
	if err := os.Symlink("/bin/sh", entry); err != nil {
		t.Fatal(err)
	}
	if err := Run(t.Context(), c, "test", nil, nil); err == nil || !strings.Contains(err.Error(), "external node_modules") {
		t.Fatalf("invalid entry: %v", err)
	}
}

func TestNodeIsolation(t *testing.T) {
	if runtime.GOOS != "darwin" || os.Getenv("FORGE_TEST_HARNESSES") != "1" {
		t.Skip("opt in to installed Node checks")
	}
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("wrong port reached") }))
	defer bad.Close()
	c, entry := nodeFixture(t)
	sibling := filepath.Join(filepath.Dir(c.Binary), "private")
	if err := os.WriteFile(sibling, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sibling, entry+".link"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("UPSTREAM", "synthetic")
	t.Setenv("NODE_OPTIONS", "--invalid-flag")
	script := fmt.Sprintf(`
const fs = require('node:fs');
if (process.env.UPSTREAM || process.env.NODE_OPTIONS || process.env.PATH !== '/usr/bin:/bin') process.exit(1);
for (const name of [%q, __filename+'.link']) {
 try {fs.readFileSync(name); process.exit(2)} catch (e) {if (e.code !== 'EPERM') throw e}
}
try {fs.writeFileSync(__filename+'.write','bad'); process.exit(3)} catch (e) {if (e.code !== 'EPERM') throw e}
fetch(%q).then(()=>process.exit(4),e=>{
 if (e.cause?.code !== 'EPERM') throw e;
 console.log('DENIED',process.env.FS_HARNESS_KEY);
});
`, sibling, bad.URL)
	if err := os.WriteFile(entry, []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	if err := Run(ctx, c, "test", &out, nil); err != nil || out.String() != "DENIED [REDACTED]\n" {
		t.Fatalf("sandbox probe: err=%v, unexpected output=%t", err, out.Len() > 0)
	}
}
