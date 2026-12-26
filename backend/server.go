// Package backend serves the v1 panel and accepts worker-initiated control and event streams.
package backend

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sync"
	"time"

	pb "forge.local/backend/internal/control"
	storage "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	_ "modernc.org/sqlite"
)

// Access identifies the object being authorized. Empty fields denote collection access.
type Access struct {
	Operation, Project, Task, Worker, Attempt, Session, Report, Artifact, Command, Action, Connection, Route string
	RepositoryAccess, RemoteBranch                                                                           string
}
type Enrollment struct {
	Name, AuthorityID string
	CertificateSHA256 [32]byte
	Capabilities      []string
}
type Config struct {
	Database, Origin string
	Modules          Modules
	Authenticate     func(*http.Request) string
	Allow            func(actor string, access Access) bool
	Workers          map[string]Enrollment
	Blobs            storage.BlobStore
	HeartbeatSeconds uint32
}
type Server struct {
	pb.UnimplementedWorkerControlServer
	cfg     Config
	catalog ts.Catalog
	editor  ts.Editor
	db      *sql.DB
	// The lock serializes changes to live connections with durable state transitions.
	mu    sync.Mutex
	links map[string]*link

	// Upgraded connections outlive http.Server.Close. Admission and shutdown
	// are serialized independently of commands and worker connection state.
	socketMu sync.Mutex
	sockets  map[*http.Request]context.CancelFunc
	socketWG sync.WaitGroup
}

func New(cfg Config, catalog ts.Catalog, editor ts.Editor) (*Server, error) {
	u, err := url.Parse(cfg.Origin)
	if err != nil || u.Host == "" || u.User != nil || u.Scheme != "https" && u.Scheme != "http" || cfg.Origin != u.Scheme+"://"+u.Host ||
		cfg.Database == "" || cfg.Authenticate == nil || cfg.Allow == nil || catalog == nil || editor == nil {
		return nil, errors.New("invalid backend configuration")
	}
	if cfg.HeartbeatSeconds == 0 {
		cfg.HeartbeatSeconds = 10
	}
	seen := map[[32]byte]bool{}
	for id, e := range cfg.Workers {
		if !idPattern.MatchString(id) || e.Name == "" || len([]rune(e.Name)) > 200 || seen[e.CertificateSHA256] || e.CertificateSHA256 == [32]byte{} {
			return nil, errors.New("invalid worker enrollment")
		}
		seen[e.CertificateSHA256] = true
	}
	db, err := sql.Open("sqlite", cfg.Database)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Server{cfg: cfg, db: db, catalog: catalog, editor: editor, links: make(map[string]*link)}
	s.sockets = make(map[*http.Request]context.CancelFunc)
	if err = s.init(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

// Track both endpoints before upgrade, including a peer that never sends
// its first frame. Preserve request values such as the private access grant.
func (s *Server) socketHandler(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithCancel(r.Context())
		r = r.WithContext(ctx)
		s.socketMu.Lock()
		if s.sockets == nil {
			s.socketMu.Unlock()
			cancel()
			fail(w, ts.ErrUnavailable)
			return
		}
		s.sockets[r] = cancel
		s.socketWG.Add(1)
		s.socketMu.Unlock()
		defer func() {
			cancel()
			s.socketMu.Lock()
			delete(s.sockets, r)
			s.socketMu.Unlock()
			s.socketWG.Done()
		}()
		next(w, r)
	}
}

// Close stops WebSocket admission, cancels and drains existing handlers,
// then releases the store. Callers still own HTTP and gRPC listeners.
func (s *Server) Close() error {
	s.socketMu.Lock()
	active := s.sockets
	s.sockets = nil
	s.socketMu.Unlock()
	// No new Add after detaching the map. Concurrent Close calls all wait.
	// closeFeed needs mu, and project streams can still be writing a cursor.
	for _, cancel := range active {
		cancel()
	}
	s.socketWG.Wait()

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, l := range s.links {
		l.revoke()
	}
	return s.db.Close()
}

func (s *Server) ControlServer(t *tls.Config) *grpc.Server {
	cfg := t.Clone()
	cfg.ClientAuth = tls.RequireAndVerifyClientCert
	server := grpc.NewServer(grpc.Creds(credentials.NewTLS(cfg)), grpc.MaxRecvMsgSize(64<<10))
	pb.RegisterWorkerControlServer(server, s)
	return server
}

func (s *Server) identity(t *tls.ConnectionState) string {
	if t == nil || len(t.VerifiedChains) == 0 || len(t.PeerCertificates) == 0 {
		return ""
	}
	pin := sha256.Sum256(t.PeerCertificates[0].Raw)
	for id, e := range s.cfg.Workers {
		if e.CertificateSHA256 == pin {
			return id
		}
	}
	return ""
}

func (s *Server) init() error {
	_, err := s.db.Exec(`
 PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY, body BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS epochs(worker TEXT, epoch TEXT, PRIMARY KEY(worker,epoch));
 CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, worker TEXT, actor TEXT, intent TEXT,
  status TEXT, body BLOB NOT NULL, target BLOB NOT NULL, UNIQUE(worker,actor,intent));
 CREATE TABLE IF NOT EXISTS cursors(id TEXT PRIMARY KEY, scope TEXT, value TEXT, expires INTEGER, UNIQUE(scope,value));
 CREATE INDEX IF NOT EXISTS cursor_expiry ON cursors(expires);
 `)
	if err != nil {
		return err
	}
	// A crash cannot distinguish an unsent command from a lost receipt.
	for id := range s.cfg.Workers {
		err = s.update(id, func(tx *sql.Tx, w *worker) error {
			if w.ID == "" {
				return sql.ErrNoRows
			}
			w.Control = false
			w.Events = false
			w.changed("snapshot", id)
			return markUnknown(tx, w)
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	return nil
}

type event struct {
	Resource, ID, Project, Task, Attempt string
	Line                                 object
}
type worker struct {
	ID, Epoch, Authority    string
	Revision, Seq, Position uint64
	Active, Queued          uint32
	Observed                time.Time
	Paused, Control, Events bool
	Capabilities            []string
	Resources               map[string]map[string]object
	History                 []event
}

func (w *worker) publish(e event) {
	w.Position++
	w.History = append(w.History, e)
	if len(w.History) > 256 {
		w.History = w.History[len(w.History)-256:]
	}
}
func (w *worker) changed(kind, id string) { w.publish(event{Resource: kind, ID: id}) }

type reader interface{ QueryRow(string, ...any) *sql.Row }

func load(r reader, id string) (worker, error) {
	var b []byte
	var w worker
	err := r.QueryRow("SELECT body FROM workers WHERE id=?", id).Scan(&b)
	if err == nil {
		err = json.Unmarshal(b, &w)
	}
	return w, err
}

// Call with mu held once serving. No network I/O inside a transaction.
func (s *Server) update(id string, fn func(*sql.Tx, *worker) error) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	w, err := load(tx, id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err = fn(tx, &w); err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT OR REPLACE INTO workers VALUES (?,?)", id, encode(w)); err != nil {
		return err
	}
	return tx.Commit()
}

// Cursor records wrap native opaque positions without assuming their format.
// Neither a provider token nor a public token confers access.
func (s *Server) cursor(scope, value string) (string, error) {
	var id string
	if _, err := s.db.Exec("DELETE FROM cursors WHERE expires<=unixepoch()"); err != nil {
		return "", err
	}
	err := s.db.QueryRow(`INSERT INTO cursors VALUES (?,?,?,unixepoch()+86400)
 ON CONFLICT(scope,value) DO UPDATE SET expires=excluded.expires RETURNING id`,
		uuid.NewString(), scope, value).Scan(&id)
	return id, err
}
func (s *Server) resolve(scope, id string) (string, error) {
	var value string
	err := s.db.QueryRow("SELECT value FROM cursors WHERE id=? AND scope=? AND expires>unixepoch()", id, scope).Scan(&value)
	if err == sql.ErrNoRows {
		return "", ts.ErrExpired
	}
	return value, err
}
func (s *Server) authority(ctx context.Context, w *worker) bool {
	if w.Authority == "" || w.Authority != s.cfg.Workers[w.ID].AuthorityID {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	id, err := s.catalog.AuthorityID(ctx)
	return err == nil && id == w.Authority
}
