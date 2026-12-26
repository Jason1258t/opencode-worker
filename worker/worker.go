// Package worker assembles the local runtime. It does not import either generated transport.
package worker

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"forge.local/blobhttp"
	st "forge.local/contracts/storage/v1"
	t "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
	"forge.local/worker/config"
	"forge.local/worker/localstore"
	"forge.local/worker/tasksqlite"
)

type Ports struct {
	Tasks    t.TaskService
	Logs     st.LogStorage
	Sessions st.SessionStorage
	Reports  st.TaskReports
	Blobs    st.BlobStore
	Delivery DeliveryGate
}
type Worker struct {
	mu              sync.Mutex
	cfg             config.Config
	tls             *tls.Config
	ports           Ports
	local           storageFiles
	lock            *os.File
	state           *sql.DB
	writes          sync.WaitGroup
	closeFns        []func() error
	epoch           string
	revision        uint64
	durable         checkpoint
	supervisor      Supervisor
	provisioner     Provisioner
	fault           error
	control, events bool
	stopping        bool
}
type checkpoint struct {
	WorkerID, Authority string
	Paused              bool
	Attempts            []*attempt
	Commands            map[string]Result
}

var ErrBusy = errors.New("another serve owns dataDir")
var ErrForbidden = errors.New("access denied")
var ErrInvalid = errors.New("invalid request")
var ErrConfig = errors.New("configuration")

func Private(path string, kind os.FileMode) error {
	info, e := os.Lstat(path)
	if e != nil {
		return e
	}
	if info.Mode().Type() != kind || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return ErrForbidden
	}
	return nil
}

// Open takes ownership before opening any database. Injected ports remain caller-owned.
func Open(ctx context.Context, c config.Config, ports Ports) (*Worker, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	profile, tc, e := c.Doctor(ports.Tasks != nil)
	if e != nil {
		return nil, fmt.Errorf("%w: %v", ErrConfig, e)
	}
	if profile.Delivery != nil {
		if ports.Delivery != nil {
			return nil, fmt.Errorf("%w: duplicate delivery gate", ErrConfig)
		}
		ports.Delivery = profile.Delivery
	}
	dir := c.Worker.DataDir
	if e = os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	if e = Private(dir, os.ModeDir); e != nil {
		return nil, e
	}
	lock, e := os.OpenFile(filepath.Join(dir, "worker.lock"), os.O_RDWR|os.O_CREATE|syscall.O_NOFOLLOW, 0600)
	if e != nil {
		return nil, e
	}
	if e = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); e != nil {
		lock.Close()
		return nil, ErrBusy
	}
	w := &Worker{cfg: c, lock: lock, epoch: rand.Text(), revision: 1, tls: tc}
	if profile.Delivery != nil || profile.ProjectsDir != "" {
		w.local.delivery = filepath.Join(dir, "delivery")
	}
	ok := false
	defer func() {
		if !ok {
			w.Close()
		}
	}()
	if ports.Tasks == nil && c.Tasks.Driver == "postgres" {
		dsn, err := c.DataSecret("postgres")
		if err != nil {
			return nil, err
		}
		db, err := taskpg.Open(ctx, dsn)
		if err != nil {
			return nil, err
		}
		ports.Tasks = db.ForWorker(c.Worker.ID)
		w.closeFns = append(w.closeFns, db.Close)
	}
	if ports.Tasks == nil {
		if e = os.MkdirAll(filepath.Dir(c.Tasks.Path), 0700); e != nil {
			return nil, e
		}
		db, e := tasksqlite.Open(c.Tasks.Path)
		if e != nil {
			return nil, e
		}
		ports.Tasks = db
		w.local.tasks = c.Tasks.Path
		w.closeFns = append(w.closeFns, db.Close)
	}
	// Bind a shared SQLite instance without taking ownership of it.
	if store, ok := ports.Tasks.(*tasksqlite.Store); ok {
		ports.Tasks = store.ForWorker(c.Worker.ID)
	}
	authority, e := ports.Tasks.AuthorityID(ctx)
	if e != nil || authority == "" {
		return nil, t.ErrUnavailable
	}
	if ports.Logs == nil || ports.Sessions == nil || ports.Reports == nil {
		if e = os.MkdirAll(filepath.Dir(c.History.Path), 0700); e != nil {
			return nil, e
		}
		h, e := localstore.Open(c.History.Path)
		if e != nil {
			return nil, e
		}
		w.local.history = c.History.Path
		w.closeFns = append(w.closeFns, h.Close)
		if ports.Logs == nil {
			ports.Logs = h
		}
		if ports.Sessions == nil {
			ports.Sessions = h
		}
		if ports.Reports == nil {
			ports.Reports = h
		}
	} else if policy := c.Worker.Admission; policy != nil && policy.MaxHistoryMiB > 0 {
		return nil, fmt.Errorf("%w: maxHistoryMiB requires local history", ErrConfig)
	}
	if ports.Blobs == nil && c.Artifacts.Driver == "supabase-storage" {
		key, err := c.DataSecret("supabase-storage")
		if err != nil {
			return nil, err
		}
		ports.Blobs, err = blobhttp.New(c.Artifacts.Endpoint, c.Artifacts.Bucket, key)
		if err != nil {
			return nil, err
		}
	}
	if ports.Blobs == nil {
		w.local.artifacts = c.Artifacts.Directory
		ports.Blobs = localstore.Blobs{Directory: c.Artifacts.Directory}
	}
	w.ports = ports
	w.state, e = sql.Open("sqlite", (&url.URL{Scheme: "file", Path: filepath.Join(dir, "state.db")}).String())
	if e != nil {
		return nil, e
	}
	w.closeFns = append(w.closeFns, w.state.Close)
	// The runner records process groups independently of the supervisor
	// mutex. Serialize SQLite writes with checkpoint updates.
	w.state.SetMaxOpenConns(1)
	if _, e = w.state.Exec("CREATE TABLE IF NOT EXISTS process_group(attempt TEXT PRIMARY KEY, pgid INTEGER NOT NULL)"); e != nil {
		return nil, e
	}
	if _, e = w.state.Exec("CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY,data BLOB)"); e != nil {
		return nil, e
	}
	var b []byte
	e = w.state.QueryRow("SELECT data FROM checkpoint WHERE id=1").Scan(&b)
	switch {
	case errors.Is(e, sql.ErrNoRows):
		w.durable = checkpoint{WorkerID: c.Worker.ID, Authority: authority, Paused: c.Worker.InitiallyPaused, Commands: map[string]Result{}}
		if e = w.save(); e != nil {
			return nil, e
		}
	case e != nil:
		return nil, e
	default:
		if e = json.Unmarshal(b, &w.durable); e != nil {
			return nil, e
		}
		if w.durable.Authority != authority || w.durable.WorkerID != c.Worker.ID {
			return nil, fmt.Errorf("%w: worker.id or TaskService authority changed", ErrConfig)
		}
	}
	// Every local command effect and final receipt share a single checkpoint.
	// A leftover acceptance therefore cannot represent a committed effect.
	interrupted := false
	for id, r := range w.durable.Commands {
		if r.Phase == "accepted" {
			r.Phase = "failed"
			r.Reason = "interrupted_before_commit"
			r.Recorded = time.Now().UTC()
			w.durable.Commands[id] = r
			interrupted = true
		}
	}
	if interrupted {
		if e = w.save(); e != nil {
			return nil, e
		}
	}
	w.supervisor = Supervisor{
		limit: c.Worker.MaxContractors, contractor: profile.Contractor,
		jobs: make(map[string]*process), deliveries: make(map[string]*deliveryWait),
		projectsDir: profile.ProjectsDir,
	}
	if c.DemoEnabled() {
		w.supervisor.demo = &profile.Demo
	}
	if profile.Contractor != nil && chainEnabled(ports.Delivery) {
		if _, ok := ports.Delivery.(chainSource); !ok {
			return nil, fmt.Errorf("%w: missing chain base provider", ErrConfig)
		}
		// Hold the one branch slot through delivery and Finish reconciliation.
		if profile.ProjectsDir == "" {
			w.supervisor.limit = 1
		}
	}
	w.provisioner = Provisioner{catalog: ports.Tasks, execution: ports.Tasks, pressure: os.DirFS("/proc/pressure")}
	if e = w.tick(ctx); e != nil {
		return nil, e
	}
	ok = true
	return w, nil
}
func (w *Worker) Close() {
	for _, wait := range w.supervisor.deliveries {
		wait.cancel()
	}
	for _, job := range w.supervisor.jobs {
		job.cancel()
	}
	// A verifier can finish between the final supervisor tick and shutdown.
	// Keep its verified result for reconciliation. Cancellation alone proves
	// nothing about an interrupted tool or a missing process.
	for _, a := range w.durable.Attempts {
		job := w.supervisor.jobs[a.Claim.AttemptID]
		if job == nil {
			continue
		}
		result := <-job.done
		delete(w.supervisor.jobs, a.Claim.AttemptID)
		if w.fault == nil && a.Git != nil && a.Stage == "running" && result.Reason == "passed" {
			// A failed checkpoint leaves the prior running intent on disk.
			// Recovery holds such an attempt rather than relaunching it.
			_ = a.saveResult(w, result)
		}
	}
	for _, job := range w.supervisor.jobs {
		<-job.done
	}
	for _, wait := range w.supervisor.deliveries {
		<-wait.done
	}
	// A timed-out driver may still be in fsync. Keep exclusive ownership
	// until the writer has returned, including after an unknown result.
	w.writes.Wait()
	for i := len(w.closeFns) - 1; i >= 0; i-- {
		w.closeFns[i]()
	}
	w.lock.Close()
}
func (w *Worker) save() error {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	return w.saveCheckpoint(ctx)
}

// Only the serialized bytes go to the background writer. Cancellation cannot
// prove absence of a commit. Quarantine this Worker on *any* failure and let
// the next exclusive owner inspect SQLite after the writer is gone.
func (w *Worker) saveCheckpoint(ctx context.Context) error {
	if w.fault != nil {
		return w.fault
	}
	b, err := json.Marshal(w.durable)
	if err == nil {
		done := make(chan error, 1)
		w.writes.Go(func() {
			_, writeErr := w.state.ExecContext(ctx, "INSERT OR REPLACE INTO checkpoint VALUES(1,?)", b)
			done <- writeErr
		})
		select {
		case err = <-done:
		case <-ctx.Done():
			err = ctx.Err()
		}
	}
	if err != nil {
		w.fault = err
		w.revision++
		return err
	}
	w.revision++
	return nil
}
func (w *Worker) Run(ctx context.Context) error {
	ctx, stop := context.WithCancel(ctx)
	ws := watchers{active: map[string]bool{}, done: make(chan string), wake: make(chan struct{}, 1)}
	defer func() { stop(); ws.wg.Wait() }()
	timer := time.NewTicker(100 * time.Millisecond)
	defer timer.Stop()
	for {
		refresh := false
		select {
		case <-ctx.Done():
			return nil
		case project := <-ws.done:
			delete(ws.active, project)
			// Do not immediately resubscribe at the same expired cursor.
			delete(w.provisioner.cursors, project)
			continue
		case <-ws.wake:
			refresh = true
		case <-timer.C:
		}
		w.mu.Lock()
		if refresh {
			w.provisioner.next = time.Time{}
		}
		op, cancel := context.WithTimeout(ctx, 4*time.Second)
		e := w.tick(op)
		cancel()
		ws.sync(ctx, &w.provisioner)
		w.mu.Unlock()
		if e != nil && ctx.Err() == nil {
			return e
		}
	}
}
func (w *Worker) Backend() (*config.Backend, *tls.Config) { return w.cfg.Backend, w.tls }
func (w *Worker) Identity() (string, string, string) {
	return w.cfg.Worker.ID, w.epoch, w.durable.Authority
}
func (w *Worker) Online(control, events bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.control = control
	w.events = events
}

type State struct {
	WorkerID string `json:"workerId"`
	Epoch    string `json:"epoch"`
	Revision uint64 `json:"revision"`
	Paused   bool   `json:"paused"`
	Active   int    `json:"active"`
	Reserved int    `json:"reserved"`
	Queued   int    `json:"queued"`
	Blocked  int    `json:"blocked"`
	Mode     string `json:"mode"`
	Control  bool   `json:"controlOnline"`
	Events   bool   `json:"eventsOnline"`
	Reason   string `json:"reason,omitempty"`
}

func (w *Worker) stateView() State {
	mode := "standalone"
	if w.cfg.Backend != nil {
		mode = "connected"
	}
	s := State{WorkerID: w.cfg.Worker.ID, Epoch: w.epoch, Revision: w.revision, Paused: w.durable.Paused, Reserved: w.supervisor.reserved(w.durable.Attempts), Queued: w.provisioner.queued, Blocked: w.provisioner.blocked, Mode: mode, Control: w.control, Events: w.events}
	for _, a := range w.durable.Attempts {
		if a.Stage == "running" && a.Status == "running" {
			s.Active++
		}
	}
	switch {
	case w.fault != nil:
		s.Reason = "checkpoint unconfirmed"
	case w.provisioner.offline:
		s.Reason = "task service unavailable"
	case s.Paused:
		s.Reason = "paused"
	case !w.supervisor.enabled():
		s.Reason = "contractor disabled"
	case w.provisioner.resourceReason != "":
		s.Reason = w.provisioner.resourceReason
	case w.provisioner.excluded > 0:
		s.Reason = "queued project outside contractor profile"
	case s.Reserved >= w.supervisor.limit:
		s.Reason = "at capacity"
	case s.Blocked > 0:
		s.Reason = "waiting for dependencies"
	}
	return s
}
func (w *Worker) Status() State { w.mu.Lock(); defer w.mu.Unlock(); return w.stateView() }
