package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateSocket(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "fsp-")
	check(t, err)
	defer os.RemoveAll(dir)
	p := filepath.Join(dir, "panel")
	ln, err := net.Listen("unix", p)
	check(t, err)
	defer ln.Close()
	check(t, os.Chmod(p, 0600))
	check(t, checkSocket(ln))
	check(t, os.Chmod(p, 0660))
	if checkSocket(ln) == nil {
		t.Fatal("shared socket accepted")
	}
	o := settings{activated: true, local: true, addr: "127.0.0.1:19090", data: dir, grpc: "127.0.0.1:1", events: "127.0.0.1:2"}
	t.Setenv("LISTEN_FDS", "0")
	if l, _, err := o.listeners(); err == nil {
		l.Close()
		t.Fatal("fell back to TCP")
	}
	cfg, _, err := o.config()
	check(t, err)
	check(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte("hello"), 0600))
	check(t, os.Mkdir(filepath.Join(dir, "assets"), 0700))
	check(t, os.Symlink("/etc/hosts", filepath.Join(dir, "assets", "escape.js")))
	root, err := os.OpenRoot(dir)
	check(t, err)
	defer root.Close()
	handler := panelFiles(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(418) }), root, cfg.Authenticate)
	for _, tc := range []struct {
		path, host string
		unix       bool
		code       int
	}{
		{"/", o.addr, true, 200}, {"/", "invalid", true, 404}, {"/", o.addr, false, 404},
		{"/assets/escape.js", o.addr, true, 404}, {"/api/v1/projects", o.addr, true, 418}, {"/tasks.db", o.addr, true, 418},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+tc.path, nil)
		r.RemoteAddr = "127.0.0.1:4000"
		if tc.unix {
			r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, ln.Addr()))
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%v got %d", tc, w.Code)
		}
	}
}
