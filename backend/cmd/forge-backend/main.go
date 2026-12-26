// Command forge-backend runs the explicitly local, single-user demo.
package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"forge.local/backend"
	"forge.local/backend/demo"
)

func loopback(addr string) bool {
	h, _, err := net.SplitHostPort(addr)
	return err == nil && net.ParseIP(h).IsLoopback()
}
func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func run() error {
	enable := flag.Bool("demo", false, "enable local test identity and in-memory tasks")
	addr := flag.String("listen", "127.0.0.1:8080", "loopback HTTP address")
	origin := flag.String("origin", "", "browser origin (defaults to http://<listen>)")
	database := flag.String("db", "forge-backend.db", "SQLite path")
	worker := flag.String("worker", "", "enable mTLS listeners for this worker ID")
	caPath := flag.String("ca", "", "client CA PEM")
	pinPath := flag.String("client-cert", "", "registered client certificate PEM")
	certPath := flag.String("cert", "", "server certificate PEM")
	keyPath := flag.String("key", "", "server private key PEM")
	control := flag.String("grpc", "127.0.0.1:8443", "gRPC listener")
	events := flag.String("events", "127.0.0.1:8444", "internal WSS listener")
	library := flag.String("connections", "", "optional private connection library SQLite file")
	summary := flag.String("analytics", "", "optional analytics summary JSON file")
	flag.Parse()
	if *origin == "" {
		*origin = "http://" + *addr
	}
	u, err := url.Parse(*origin)
	if !*enable || !loopback(*addr) || !loopback(*control) || !loopback(*events) || err != nil || !(u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()) {
		return errors.New("use -demo with loopback listeners and a local origin")
	}
	tasks := demo.NewTasks()
	cfg := backend.Config{Database: *database, Origin: *origin,
		Authenticate: func(r *http.Request) string {
			if loopback(r.RemoteAddr) && (r.Host == *addr || r.Host == u.Host) {
				return "local-demo"
			}
			return ""
		}, Allow: func(actor string, _ backend.Access) bool { return actor == "local-demo" }}
	var transport *tls.Config
	if *worker != "" {
		cert, err := tls.LoadX509KeyPair(*certPath, *keyPath)
		if err != nil {
			return err
		}
		ca, err := os.ReadFile(*caPath)
		if err != nil {
			return err
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(ca) {
			return errors.New("invalid CA")
		}
		leaf, err := os.ReadFile(*pinPath)
		if err != nil {
			return err
		}
		block, _ := pem.Decode(leaf)
		if block == nil || block.Type != "CERTIFICATE" {
			return errors.New("invalid worker certificate")
		}
		transport = &tls.Config{Certificates: []tls.Certificate{cert}, ClientCAs: roots, ClientAuth: tls.RequireAndVerifyClientCert, MinVersion: tls.VersionTLS13}
		authority, _ := tasks.AuthorityID(context.Background())
		cfg.Workers = map[string]backend.Enrollment{*worker: {Name: *worker, CertificateSHA256: sha256.Sum256(block.Bytes), AuthorityID: authority, Capabilities: []string{"pause", "resume", "cancelAttempt", "sessions"}}}
	}
	if *database != ":memory:" {
		f, err := os.OpenFile(*database, os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			return err
		}
		f.Close()
	}
	cfg.Modules.AnalyticsFile = *summary
	if *library != "" {
		lib, e := backend.OpenConnections(*library)
		if e != nil {
			return e
		}
		defer lib.Close()
		cfg.Modules.Library = lib
	}
	app, err := backend.New(cfg, tasks, tasks)
	if err != nil {
		return err
	}
	defer app.Close()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	errs := make(chan error, 3)
	if transport != nil {
		ln, err := net.Listen("tcp", *control)
		if err != nil {
			return err
		}
		g := app.ControlServer(transport)
		defer g.Stop()
		go func() { errs <- g.Serve(ln) }()
		ws := &http.Server{Addr: *events, TLSConfig: transport, Handler: app.WorkerEvents(), ReadHeaderTimeout: 5 * time.Second}
		defer ws.Close()
		go func() { errs <- ws.ListenAndServeTLS("", "") }()
	}
	panel := &http.Server{Addr: *addr, Handler: app.Panel(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second}
	defer panel.Close()
	fmt.Println("Local demo http://" + *addr + "/api/v1/projects")
	go func() { errs <- panel.ListenAndServe() }()
	select {
	case <-ctx.Done():
		return nil
	case err := <-errs:
		return err
	}
}
