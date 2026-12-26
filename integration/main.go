// Local, disposable integration fixture. Run via run.sh from this directory.
package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"forge.local/backend"
	"forge.local/backend/operations"
	t "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
	"forge.local/worker/localstore"
	"forge.local/worker/tasksqlite"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}
func listen() net.Listener { ln, err := net.Listen("tcp4", "127.0.0.1:0"); check(err); return ln }
func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func run() error {
	d := os.Args[1]
	path := func(name string) string { return filepath.Join(d, name) }
	read := func(name string) []byte { b, e := os.ReadFile(path(name)); check(e); return b }
	scenario := "check.cjs"
	var tasks interface {
		t.Catalog
		t.Editor
		RegisterProject(context.Context, t.Write, string, string) (t.Project, error)
		Close() error
	}
	var err error
	var modules backend.Modules
	if len(os.Args) == 3 && os.Args[2] == "project" {
		scenario = "project.cjs"
		lib, e := backend.OpenConnections(path("profiles.db"))
		check(e)
		defer lib.Close()
		modules = backend.Modules{Library: lib, AnalyticsFile: path("panel.json")}
		ops, e := operations.OpenPostgres(context.Background(), "site", "../worker/office/example.json", path("worker.yaml"), "FS_OFFICE_PANEL_DB", lib)
		check(e)
		defer ops.Close()
		modules.Operations = ops.Snapshot
		tasks, err = taskpg.Open(context.Background(), os.Getenv("FS_PANEL_DB"))
	} else {
		tasks, err = tasksqlite.Open(path("data/tasks.db"))
	}
	check(err)
	defer tasks.Close()
	ctx := context.Background()
	_, err = tasks.RegisterProject(ctx, t.Write{ActorID: "fixture", IdempotencyKey: "register"}, "site", path("project"))
	check(err)
	authority, err := tasks.AuthorityID(ctx)
	check(err)
	panel, control, events := listen(), listen(), listen()
	origin := "http://" + panel.Addr().String()
	block, _ := pem.Decode(read("worker.pem"))
	cert, err := tls.LoadX509KeyPair(path("server.pem"), path("server.key"))
	check(err)
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(read("ca.pem")) {
		panic("invalid CA")
	}
	transport := &tls.Config{Certificates: []tls.Certificate{cert}, ClientCAs: roots, ClientAuth: tls.RequireAndVerifyClientCert, MinVersion: tls.VersionTLS13}
	app, err := backend.New(backend.Config{
		Modules: modules, Database: path("backend.db"), Origin: origin,
		Authenticate: func(r *http.Request) string {
			if r.Host == panel.Addr().String() {
				return "local-demo"
			}
			return ""
		},
		Allow:   func(actor string, _ backend.Access) bool { return actor == "local-demo" },
		Workers: map[string]backend.Enrollment{"home": {Name: "home", CertificateSHA256: sha256.Sum256(block.Bytes), AuthorityID: authority, Capabilities: []string{"pause", "resume", "cancelAttempt", "sessions"}}},
		Blobs:   localstore.Blobs{Directory: path("data/artifacts")},
	}, tasks, tasks)
	check(err)
	defer app.Close()
	g := app.ControlServer(transport)
	defer g.Stop()
	go g.Serve(faultListener{control, path("hold-ack")})
	// Simulate a WSS outage without closing gRPC or adding any HTTP control routes.
	var mu sync.Mutex
	var socket net.Conn
	down := func() bool { _, err := os.Stat(path("disconnect")); return err == nil }
	ingest := app.WorkerEvents()
	ws := &http.Server{TLSConfig: transport, ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if down() {
			w.WriteHeader(503)
			return
		}
		ingest.ServeHTTP(w, r)
	}), ConnState: func(c net.Conn, s http.ConnState) {
		if s == http.StateHijacked {
			mu.Lock()
			socket = c
			mu.Unlock()
		}
	}}
	defer ws.Close()
	go ws.ServeTLS(events, "", "")
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				if down() {
					mu.Lock()
					if socket != nil {
						socket.Close()
						socket = nil
					}
					mu.Unlock()
				}
			}
		}
	}()
	mux := http.NewServeMux()
	mux.Handle("/api/v1/", app.Panel())
	mux.Handle("/", http.FileServer(http.Dir("../frontend/dist")))
	ui := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	defer ui.Close()
	go ui.Serve(panel)
	test := exec.Command("node", scenario, d, origin, control.Addr().String(), events.Addr().String())
	test.Stdout = os.Stdout
	test.Stderr = os.Stderr
	fmt.Println("local integration", origin)
	return test.Run()
}

// Hold only worker-to-backend traffic after mTLS. Discard the buffered
// ciphertext when the worker restarts, forcing receipt lookup on reconnect.
type faultListener struct {
	net.Listener
	flag string
}
type faultConn struct {
	net.Conn
	flag string
}

func (l faultListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return faultConn{c, l.flag}, nil
}
func (c faultConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if _, e := os.Stat(c.flag); e != nil || n == 0 {
		return n, err
	}
	until := time.Now().Add(10 * time.Second)
	for time.Now().Before(until) {
		if _, e := os.Stat(c.flag); e != nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	c.Close()
	return 0, net.ErrClosed
}
