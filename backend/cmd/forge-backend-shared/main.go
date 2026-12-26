// Command forge-backend-shared runs a single-user, loopback-only panel
// with a persistent TaskService and a shared local immutable BlobStore.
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
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"forge.local/backend"
	"forge.local/backend/operations"
	"forge.local/backend/repositories"
	"forge.local/blobhttp"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/gateway"
	"forge.local/taskpg"
	"forge.local/worker/localstore"
	"forge.local/worker/tasksqlite"
)

type settings struct {
	accessHost, accessNode                                                                     string
	activated                                                                                  bool
	staticDir                                                                                  string
	officePG                                                                                   bool
	officeDSNEnv                                                                               string
	officeDir, roster, officeProject, workerProfile                                            string
	connections, analytics, storage                                                            string
	data, driver, project, root, worker, addr, origin, grpc, events, ca, cert, key, clientCert string
	local                                                                                      bool
}

func main() {
	var o settings
	flag.StringVar(&o.accessHost, "access-host", "", "private Tailscale Serve HTTPS host:port")
	flag.StringVar(&o.accessNode, "access-node", "", "authorized stable Tailscale device ID (requires second systemd socket)")
	flag.BoolVar(&o.activated, "panel-systemd", false, "require one private systemd Unix socket for HTTP")
	flag.StringVar(&o.staticDir, "static-dir", "", "optional trusted frontend dist directory")
	flag.BoolVar(&o.local, "local-user", false, "enable single-user authentication on loopback only")
	flag.StringVar(&o.data, "data-dir", "", "private shared directory (worker dataDir)")
	flag.StringVar(&o.driver, "tasks", "sqlite", "sqlite or postgres (FS_PANEL_DB)")
	flag.StringVar(&o.project, "init-project", "", "register this project if requested")
	flag.StringVar(&o.root, "project-root", "", "project registration root")
	flag.StringVar(&o.addr, "listen", "127.0.0.1:8080", "panel HTTP address")
	flag.StringVar(&o.origin, "origin", "", "local browser origin (default http://<listen>)")
	flag.StringVar(&o.worker, "worker", "", "enrolled worker ID, enables both mTLS listeners")
	flag.StringVar(&o.grpc, "grpc", "127.0.0.1:8443", "control listener")
	flag.StringVar(&o.events, "events", "127.0.0.1:8444", "internal WSS listener")
	flag.StringVar(&o.ca, "ca", "", "worker client CA PEM")
	flag.StringVar(&o.cert, "cert", "", "server certificate PEM")
	flag.StringVar(&o.key, "key", "", "server private key PEM")
	flag.StringVar(&o.clientCert, "client-cert", "", "pinned worker certificate PEM")
	flag.StringVar(&o.connections, "connections", "", "private model connection library path")
	flag.StringVar(&o.analytics, "analytics", "", "JSON summary exported by forge-analytics")
	flag.StringVar(&o.storage, "artifacts", "local", "local or supabase-storage")
	flag.StringVar(&o.officeDir, "office-dir", "", "private SQLite office ledger directory")
	flag.Func("office-dsn-env", "environment variable name for the PostgreSQL office dashboard reader DSN", o.selectPostgresOffice)
	flag.StringVar(&o.roster, "office-roster", "", "trusted office roster JSON")
	flag.StringVar(&o.officeProject, "office-project", "", "single project authorized for operations")
	flag.StringVar(&o.workerProfile, "worker-profile", "", "optional local worker YAML for module inventory")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := o.run(ctx); err != nil {
		log.Fatal(err)
	}
}
func loopback(addr string) bool {
	h, p, err := net.SplitHostPort(addr)
	return err == nil && p != "" && net.ParseIP(h).IsLoopback()
}

var id = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

func (o settings) config() (backend.Config, *tls.Config, error) {
	if o.origin == "" {
		o.origin = "http://" + o.addr
	}
	u, err := url.Parse(o.origin)
	if !o.local || o.data == "" || !loopback(o.addr) || !loopback(o.grpc) || !loopback(o.events) || err != nil ||
		(u.Scheme != "http" && u.Scheme != "https") || o.origin != u.Scheme+"://"+u.Host ||
		!(u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()) {
		return backend.Config{}, nil, errors.New("require -local-user, -data-dir and local listeners and origin")
	}
	if o.project != "" && !id.MatchString(o.project) {
		return backend.Config{}, nil, ts.ErrInvalidRequest
	}
	cfg := backend.Config{Database: filepath.Join(o.data, "backend.db"), Origin: o.origin,
		Blobs: localstore.Blobs{Directory: filepath.Join(o.data, "artifacts")},
		Authenticate: func(r *http.Request) string {
			if o.localPeer(r) && (r.Host == o.addr || r.Host == u.Host) && validAccess(r) {
				return "local-panel"
			}
			return ""
		}, Allow: func(actor string, _ backend.Access) bool { return actor == "local-panel" }}
	if o.worker == "" {
		return cfg, nil, nil
	}
	if !id.MatchString(o.worker) {
		return cfg, nil, ts.ErrInvalidRequest
	}
	pair, err := tls.LoadX509KeyPair(o.cert, o.key)
	if err != nil {
		return cfg, nil, err
	}
	ca, err := os.ReadFile(o.ca)
	if err != nil {
		return cfg, nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return cfg, nil, errors.New("invalid CA")
	}
	data, err := os.ReadFile(o.clientCert)
	if err != nil {
		return cfg, nil, err
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		return cfg, nil, errors.New("invalid client certificate")
	}
	leaf, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return cfg, nil, err
	}
	cfg.Workers = map[string]backend.Enrollment{o.worker: {Name: o.worker, CertificateSHA256: sha256.Sum256(leaf.Raw), Capabilities: []string{"pause", "resume", "cancelAttempt", "sessions"}}}
	transport := &tls.Config{Certificates: []tls.Certificate{pair}, ClientCAs: roots, ClientAuth: tls.RequireAndVerifyClientCert, MinVersion: tls.VersionTLS13}
	return cfg, transport, nil
}

type service interface {
	ts.Catalog
	ts.Editor
	RegisterProject(context.Context, ts.Write, string, string) (ts.Project, error)
	Close() error
}

func (o settings) open(ctx context.Context) (service, error) {
	switch o.driver {
	case "postgres":
		dsn := os.Getenv("FS_PANEL_DB")
		if dsn == "" {
			return nil, errors.New("FS_PANEL_DB is required for postgres")
		}
		return taskpg.Open(ctx, dsn)
	case "sqlite":
		return tasksqlite.Open(filepath.Join(o.data, "tasks.db"))
	default:
		return nil, errors.New("unsupported TaskService driver")
	}
}
func (o *settings) selectPostgresOffice(name string) error {
	o.officePG = true
	o.officeDSNEnv = name
	return nil
}

func (o settings) openOffice(ctx context.Context, lib *gateway.Library) (*operations.Source, error) {
	if o.officePG || o.officeDSNEnv != "" {
		if o.officeDir != "" {
			return nil, errors.New("-office-dir and -office-dsn-env are mutually exclusive")
		}
		return operations.OpenPostgres(ctx, o.officeProject, o.roster, o.workerProfile, o.officeDSNEnv, lib)
	}
	if o.officeDir == "" && o.roster == "" && o.officeProject == "" && o.workerProfile == "" {
		return nil, nil
	}
	return operations.Open(o.officeProject, o.officeDir, o.roster, o.workerProfile, lib)
}

func (o settings) run(ctx context.Context) error {
	cfg, transport, err := o.config()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(o.data, 0700); err != nil {
		return err
	}
	stat, err := os.Lstat(o.data)
	if err != nil || !stat.IsDir() || stat.Mode().Perm()&0077 != 0 {
		return errors.New("data-dir must be a private directory (0700)")
	}
	for _, name := range []string{"tasks.db", "backend.db", "artifacts"} {
		info, err := os.Lstat(filepath.Join(o.data, name))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("invalid shared profile entry")
		}
	}
	cfg.Modules.AnalyticsFile = o.analytics
	if o.connections != "" {
		lib, e := backend.OpenConnections(o.connections)
		if e != nil {
			return e
		}
		defer lib.Close()
		cfg.Modules.Library = lib
	}
	source, e := o.openOffice(ctx, cfg.Modules.Library)
	if e != nil {
		return e
	}
	if source != nil {
		defer source.Close()
		cfg.Modules.Operations = source.Snapshot
	}
	switch o.storage {
	case "", "local":
	case "supabase-storage":
		cfg.Blobs, err = blobhttp.New(os.Getenv("FS_STORAGE_ENDPOINT"), os.Getenv("FS_STORAGE_BUCKET"), os.Getenv("FS_STORAGE_KEY"))
		if err != nil {
			return err
		}
	default:
		return errors.New("unknown artifact driver")
	}
	svc, err := o.open(ctx)
	if err != nil {
		return err
	}
	defer svc.Close()
	authority, err := svc.AuthorityID(ctx)
	if err != nil || authority == "" {
		return ts.ErrUnavailable
	}
	if o.worker != "" {
		e := cfg.Workers[o.worker]
		e.AuthorityID = authority
		cfg.Workers[o.worker] = e
	}
	if root, policy := os.Getenv("FS_PROJECTS_DIR"), os.Getenv("FS_REPOSITORY_POLICY"); root != "" || policy != "" {
		local, ok := svc.(*tasksqlite.Store)
		if !ok || root == "" || policy == "" || o.worker == "" || !o.activated {
			return errors.New("repository profiles require local SQLite, private systemd sockets and an enrolled Worker")
		}
		projects, err := repositories.Open(root, policy, o.connections, local, cfg.Modules.Library)
		if err != nil {
			return errors.New("invalid repository profile configuration")
		}
		cfg.Modules.RepositoryProfiles = projects
		svc = local.WithQueueCheck(projects.CheckQueue)
		cfg.Modules.ProjectOperations = func(ctx context.Context, id string) (any, error) {
			if id == o.officeProject && source != nil {
				return source.Snapshot(ctx)
			}
			return projects.Snapshot(ctx, id, o.workerProfile)
		}
	}
	app, err := backend.New(cfg, svc, svc)
	if err != nil {
		return err
	}
	defer app.Close()
	httpLn, accessLn, err := o.listeners()
	if err != nil {
		return err
	}
	defer httpLn.Close()
	if accessLn != nil {
		defer accessLn.Close()
	}
	var controlLn, eventLn net.Listener
	if transport != nil {
		controlLn, err = net.Listen("tcp", o.grpc)
		if err != nil {
			return err
		}
		defer controlLn.Close()
		eventLn, err = net.Listen("tcp", o.events)
		if err != nil {
			return err
		}
		defer eventLn.Close()
	}
	if o.project != "" {
		_, err = svc.RegisterProject(ctx, ts.Write{ActorID: "local-admin", IdempotencyKey: "register-" + o.project}, o.project, o.root)
		if err != nil {
			return err
		}
	}
	errs := make(chan error, 4)
	if transport != nil {
		g := app.ControlServer(transport)
		defer g.Stop()
		ws := &http.Server{TLSConfig: transport, Handler: app.WorkerEvents(), ReadHeaderTimeout: 5 * time.Second}
		defer ws.Close()
		go func() { errs <- g.Serve(controlLn) }()
		go func() { errs <- ws.ServeTLS(eventLn, "", "") }()
	}
	handler := app.Panel()
	if o.staticDir != "" {
		root, err := os.OpenRoot(o.staticDir)
		if err != nil {
			return err
		}
		defer root.Close()
		handler = panelFiles(handler, root, cfg.Authenticate)
	}
	newPanel := func(h http.Handler) *http.Server {
		return &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 60 * time.Second}
	}
	if accessLn != nil {
		ids := localWhois()
		defer ids.CloseIdleConnections()
		private := newPanel(o.privatePanel(handler, ids, cfg.Origin))
		defer private.Close()
		go func() { errs <- private.Serve(accessLn) }()
	}
	panel := newPanel(handler)
	defer panel.Close()
	fmt.Printf("Local panel http://%s/api/v1/projects (%s)\n", httpLn.Addr(), o.driver)
	go func() { errs <- panel.Serve(httpLn) }()
	select {
	case <-ctx.Done():
		return nil
	case err := <-errs:
		return err
	}
}
