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
	"sync/atomic"
	"testing"
	"time"
)

func TestIsolation(t *testing.T) {
	for _, id := range []string{"claude-code", "codex", "deepseek"} {
		t.Run(id, func(t *testing.T) { checkIsolation(t, id) })
	}
}
func checkIsolation(t *testing.T, id string) {
	var calls atomic.Int32
	good := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); fmt.Fprint(w, "RELAY") }))
	defer good.Close()
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("wrong port reached") }))
	defer bad.Close()
	outside := t.TempDir()
	t.Setenv("HOME", outside)
	t.Setenv("LEAK_TEST", "secret")
	if err := os.MkdirAll(filepath.Join(outside, ".config"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"other", ".config/private"} {
		if err := os.WriteFile(filepath.Join(outside, name), []byte("secret"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	c := fixture(t, fmt.Sprintf(`
set -eu
test -z "${LEAK_TEST-}" || exit 11
echo PERMITTED >inside
echo PROFILE >"$HOME/owned"
if cat '%s/.config/private' 2>/dev/null; then exit 12; fi
if cat '%s/other' 2>/dev/null; then exit 13; fi
if cat link 2>/dev/null; then exit 14; fi
if (echo BAD >'%s/write') 2>/dev/null; then exit 15; fi
/usr/bin/curl -fsS --max-time 2 '%s'
if /usr/bin/curl -fsS --max-time 2 '%s' 2>/dev/null; then exit 16; fi
echo SAFE
`, outside, outside, outside, good.URL, bad.URL))
	c.Dir = t.TempDir()
	if err := os.Symlink(filepath.Join(outside, "other"), filepath.Join(c.Dir, "link")); err != nil {
		t.Fatal(err)
	}
	c.ID = id
	c.Format = messages
	c.BaseURL = good.URL
	if id != "claude-code" {
		c.Format = responses
		c.BaseURL += "/v1"
	}
	c.Isolate = true
	var out bytes.Buffer
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	err := Run(ctx, c, "test", &out, &out)
	if runtime.GOOS != "darwin" {
		if err == nil || !strings.Contains(err.Error(), "macOS") || out.Len() != 0 {
			t.Fatal("unexpected fallback")
		}
		return
	}
	if err != nil || !strings.Contains(out.String(), "RELAYSAFE") || calls.Load() != 1 || strings.Contains(out.String(), "secret") {
		t.Fatalf("err=%v output=%q calls=%d", err, out.String(), calls.Load())
	}
	if _, err := os.Stat(filepath.Join(outside, "write")); !os.IsNotExist(err) {
		t.Fatal("write leaked")
	}
	if b, err := os.ReadFile(filepath.Join(c.Dir, "inside")); err != nil || string(b) != "PERMITTED\n" {
		t.Fatal("workspace unavailable")
	}
}
