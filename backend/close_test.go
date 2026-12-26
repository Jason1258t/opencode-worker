package backend

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"forge.local/backend/demo"
	ts "forge.local/contracts/taskservice/v1"
	"github.com/coder/websocket"
)

type closingCatalog struct {
	*demo.Tasks
	closing, release chan struct{}
}
type closingSubscription struct {
	ts.Subscription
	owner *closingCatalog
}

func (m *closingCatalog) Watch(ctx context.Context, p, after string) (ts.Subscription, error) {
	s, err := m.Tasks.Watch(ctx, p, after)
	if err != nil {
		return nil, err
	}
	return &closingSubscription{s, m}, nil
}
func (s *closingSubscription) Close() error {
	close(s.owner.closing)
	<-s.owner.release
	return s.Subscription.Close()
}

func panelEndpoint(p panelClient) (string, *websocket.DialOptions) {
	return "ws" + strings.TrimPrefix(p.url, "http") + "/events", &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {origin}, "X-Test-Actor": {"owner"}}}
}
func rejectUpgrade(t *testing.T, addr string, opts *websocket.DialOptions) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, addr, opts)
	if c != nil {
		c.CloseNow()
	}
	if err == nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 before upgrade, got %v", err)
	}
}

// A closing subscription still owns its store. Shutdown may wait for it,
// but must let other users of the worker lock make progress in the meantime.
func TestCloseDrainsProjectStream(t *testing.T) {
	m := &closingCatalog{demo.NewTasks(), make(chan struct{}), make(chan struct{})}
	release := sync.OnceFunc(func() { close(m.release) })
	s, e := New(baseConfig(t), m, m)
	must(t, e)
	defer s.Close()
	defer release()
	p := panel(t, s)
	c := p.subscribe("owner", object{"projectId": "site"}, field(p.get(tasks, "TaskPage"), "cursor"))
	readFrame(t, c, "server", "ready")
	stopped := make(chan error, 2)
	go func() { stopped <- s.Close() }()
	select {
	case <-m.closing:
	case err := <-stopped:
		t.Fatalf("returned before subscription cleanup: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("subscription not canceled")
	}
	go func() { stopped <- s.Close() }()
	addr, opts := panelEndpoint(p)
	rejectUpgrade(t, addr, opts)
	if !s.mu.TryLock() {
		t.Fatal("worker commands blocked by shutdown")
	}
	s.mu.Unlock()
	must(t, s.db.PingContext(t.Context()))
	select {
	case err := <-stopped:
		t.Fatalf("closed before drain: %v", err)
	default:
	}
	release()
	for range 2 {
		select {
		case err := <-stopped:
			must(t, err)
		case <-time.After(2 * time.Second):
			t.Fatal("close did not finish")
		}
	}
	if s.db.Stats().OpenConnections != 0 {
		t.Fatal("store still open")
	}
	rejectUpgrade(t, addr, opts)
}

// Neither an authenticated client that never sends its first message nor
// an idle connected worker may make shutdown wait for a peer handshake.
func TestCloseSilentWebSockets(t *testing.T) {
	r := setup(t)
	_, id := r.connect("boot", r.authority)
	feed := r.events("boot", id, "0")
	addr, opts := panelEndpoint(r.panelClient)
	tr := &http.Transport{TLSClientConfig: r.pki.client}
	defer tr.CloseIdleConnections()
	workerOpts := &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}}
	dial := func(url string, opts *websocket.DialOptions) *websocket.Conn {
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		c, _, err := websocket.Dial(ctx, url, opts)
		must(t, err)
		t.Cleanup(func() { c.CloseNow() })
		return c
	}
	clients := []*websocket.Conn{dial(addr, opts), dial(r.wsURL, workerOpts), feed}
	stopped := make(chan error, 1)
	go func() { stopped <- r.Close() }()
	select {
	case e := <-stopped:
		must(t, e)
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown waiting for idle client")
	}
	rejectUpgrade(t, r.wsURL, workerOpts)
	rejectUpgrade(t, addr, opts)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	for _, c := range clients {
		if _, _, e := c.Read(ctx); e == nil || ctx.Err() != nil {
			t.Fatalf("socket not closed: %v", e)
		}
	}
	must(t, r.Close())
}
