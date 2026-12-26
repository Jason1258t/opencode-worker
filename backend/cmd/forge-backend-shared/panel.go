package main

import (
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
)

func (o settings) localPeer(r *http.Request) bool {
	if !o.activated {
		return loopback(r.RemoteAddr)
	}
	addr, ok := r.Context().Value(http.LocalAddrContextKey).(*net.UnixAddr)
	return ok && addr != nil && addr.Net == "unix" && filepath.IsAbs(addr.Name)
}

func (o settings) listeners() (net.Listener, net.Listener, error) {
	dual := o.accessHost != "" || o.accessNode != ""
	n := 1
	if dual {
		if !o.activated || !tailHost.MatchString(o.accessHost) || !nodeID.MatchString(o.accessNode) {
			return nil, nil, errors.New("invalid private panel settings")
		}
		n = 2
	}
	if !o.activated {
		ln, err := net.Listen("tcp", o.addr)
		return ln, nil, err
	}
	if os.Getenv("LISTEN_PID") != strconv.Itoa(os.Getpid()) || os.Getenv("LISTEN_FDS") != strconv.Itoa(n) {
		return nil, nil, errors.New("unexpected systemd socket count")
	}
	a, e := activatedSocket(3)
	if e != nil {
		return nil, nil, e
	}
	if !dual {
		if a.Addr().String() == accessPath {
			a.Close()
			return nil, nil, errors.New("access socket requires device authentication")
		}
		return a, nil, nil
	}
	b, e := activatedSocket(4)
	if e != nil {
		a.Close()
		return nil, nil, e
	}
	if a.Addr().String() == accessPath {
		a, b = b, a
	}
	if a.Addr().String() != "/run/forge-spirits-panel.sock" || b.Addr().String() != accessPath || !rootSocket(accessPath) {
		a.Close()
		b.Close()
		return nil, nil, errors.New("unexpected systemd socket identity")
	}
	return a, b, nil
}
func activatedSocket(fd uintptr) (net.Listener, error) {
	f := os.NewFile(fd, "systemd")
	if f == nil {
		return nil, errors.New("missing socket")
	}
	defer f.Close()
	ln, err := net.FileListener(f)
	if err != nil {
		return nil, err
	}
	if err = checkSocket(ln); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

func checkSocket(ln net.Listener) error {
	a, ok := ln.Addr().(*net.UnixAddr)
	if ok && a.Net == "unix" && filepath.IsAbs(a.Name) {
		st, err := os.Lstat(a.Name)
		if err == nil && st.Mode()&os.ModeSocket != 0 && st.Mode().Perm() == 0600 {
			return nil
		}
	}
	return errors.New("require a private Unix stream socket (0600)")
}

var asset = regexp.MustCompile("^/assets/[A-Za-z0-9_-]+[.](js|css|svg|woff2)$")

func panelFiles(api http.Handler, root *os.Root, authenticate func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p != "/" && p != "/index.html" && p != "/spirit.svg" && !asset.MatchString(p) {
			api.ServeHTTP(w, r)
			return
		}
		if authenticate(r) == "" || (r.Method != "GET" && r.Method != "HEAD") {
			http.NotFound(w, r)
			return
		}
		if p == "/" {
			p = "/index.html"
		}
		f, err := root.Open(p[1:])
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil || !st.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
		http.ServeContent(w, r, st.Name(), st.ModTime(), f)
	})
}
