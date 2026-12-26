package browser

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestStrictLocalOrigin(t *testing.T) {
	for _, raw := range []string{"https://127.0.0.1:8080", "http://localhost:80", "file:///tmp/x", "http://127.0.0.1.example:80", "http://127.0.0.1@other:80/", "http://x@127.0.0.1:80/", "http://127.0.0.1:70000", "http://127.0.0.1:0", "http://127.0.0.1:80/?a=secret"} {
		if _, err := origin(raw); err == nil {
			t.Fatalf("allowed %s", raw)
		}
	}
}

func TestTimeoutDoesNotRemoveOtherProfiles(t *testing.T) {
	home := t.TempDir()
	t.Setenv("TMPDIR", home)
	t.Setenv("SECRET_TEST", "must-not-pass")
	fake := filepath.Join(home, "fixture")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\n[ -z \"$SECRET_TEST\" ] || exit 1\nexec /bin/sleep 30\n"), 0700); err != nil {
		t.Fatal(err)
	}
	_, _, err := Capture(t.Context(), Config{Chrome: fake, URL: "http://127.0.0.1:3456/", Timeout: 300 * time.Millisecond})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	entries, e := os.ReadDir(home)
	if e != nil || len(entries) != 1 || entries[0].Name() != "fixture" {
		t.Fatal(entries, e)
	}
}

func TestLocalChrome(t *testing.T) {
	chrome := Find()
	if b := os.Getenv("FORGE_CHROME"); b != "" {
		chrome = b
	}
	if chrome == "" {
		t.Skip("Chromium unavailable")
	}
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	var foreign atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { foreign.Add(1) }))
	defer other.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			fmt.Fprintf(w, `<!doctype html><img src="%s/blocked"><script>setTimeout(()=>{document.body.innerHTML='<div id="ready">rendered</div>'},150)</script>`, other.URL)
		case "/cancel":
			cancel()
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	c := Config{Chrome: chrome, URL: server.URL + "/", Selector: "#ready", Timeout: 30 * time.Second}
	b, r, err := Capture(t.Context(), c)
	if err != nil {
		t.Fatal(err)
	}
	if r.SHA256 != fmt.Sprintf("%x", sha256.Sum256(b)) || r.HTTPStatus != 200 || r.Size != len(b) || r.Width < 1 || r.Height < 1 {
		t.Fatal(r)
	}
	if foreign.Load() != 0 {
		t.Fatal("cross-origin resource reached the server")
	}
	t.Logf("verified %+v", r)
	c.URL = server.URL + "/missing"
	c.Selector = "body"
	if _, _, err = Capture(t.Context(), c); err == nil {
		t.Fatal("accepted 404")
	}
	c.URL = server.URL + "/cancel"
	if _, _, err = Capture(ctx, c); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	entries, e := os.ReadDir(tmp)
	if e != nil || len(entries) != 0 {
		t.Fatal(entries, e)
	}
}
