//go:build forge_live_whois

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/backend"
	"forge.local/backend/demo"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// This opt-in test only serves temporary Unix sockets. No systemd activation,
// Tailscale Serve, production panel or external network listener is involved.
func TestPrivatePanelLiveWhoisOutage(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	dir := t.TempDir()
	o := settings{
		accessHost: os.Getenv("FS_ACCESS_HOST"), accessNode: os.Getenv("FS_ACCESS_NODE"),
		activated: true, local: true, data: dir,
		addr: "127.0.0.1:19090", grpc: "127.0.0.1:0", events: "127.0.0.1:0",
	}
	ip, err := netip.ParseAddr(os.Getenv("FS_TEST_ACCESS_IP"))
	if err != nil || ip.Zone() != "" || !tailHost.MatchString(o.accessHost) || !nodeID.MatchString(o.accessNode) ||
		!(netip.MustParsePrefix("100.64.0.0/10").Contains(ip) || netip.MustParsePrefix("fd7a:115c:a1e0::/48").Contains(ip)) {
		t.Fatal("require FS_ACCESS_HOST, pinned FS_ACCESS_NODE and FS_TEST_ACCESS_IP for the authorized peer")
	}
	direct := localWhois()
	defer direct.CloseIdleConnections()
	// The forwarding envelope is local test input. Obtain the actual login
	// from the daemon and require the independently pinned device ID.
	header := http.Header{}
	header.Set("Origin", "https://"+o.accessHost)
	header.Set("X-Forwarded-Host", o.accessHost)
	header.Set("X-Forwarded-Proto", "https")
	header.Set("X-Forwarded-For", ip.String())
	header.Set("Tailscale-User-Login", livePeerLogin(t, ctx, direct, ip, o.accessNode))

	// A private alias allows a real ENOENT on the next dial without modifying
	// tailscaled. Prevent pooled connections from surviving the simulated loss.
	alias := filepath.Join(dir, "whois")
	const socket = "/var/run/tailscale/tailscaled.sock"
	check(t, os.Symlink(socket, alias))
	ids := localWhois()
	defer ids.CloseIdleConnections()
	var reached, missing atomic.Int32
	tr := ids.Transport.(*http.Transport)
	tr.DisableKeepAlives = true
	tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		conn, err := (&net.Dialer{}).DialContext(ctx, "unix", alias)
		if errors.Is(err, os.ErrNotExist) {
			missing.Add(1)
		} else if err == nil {
			reached.Add(1)
		}
		return conn, err
	}
	cfg, _, err := o.config()
	check(t, err)
	tasks := demo.NewTasks()
	app, err := backend.New(cfg, tasks, tasks)
	check(t, err)
	defer app.Close()
	local := unixPanelClient(t, filepath.Join(dir, "operator"), app.Panel())
	private := unixPanelClient(t, filepath.Join(dir, "access"), o.privatePanel(app.Panel(), ids, cfg.Origin))
	get := func(c *http.Client, want int) string {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, "GET", cfg.Origin+"/api/v1/projects/site/tasks", nil)
		check(t, err)
		if c == private {
			req.Header = header.Clone()
		}
		res, err := c.Do(req)
		check(t, err)
		defer res.Body.Close()
		if res.StatusCode != want {
			t.Fatalf("HTTP %d, want %d", res.StatusCode, want)
		}
		if want != 200 {
			return ""
		}
		var page struct{ Cursor string }
		check(t, json.NewDecoder(res.Body).Decode(&page))
		return page.Cursor
	}
	get(local, 200)
	cursor := get(private, 200)
	ws, _, err := websocket.Dial(ctx, "ws://"+o.addr+"/api/v1/events", &websocket.DialOptions{HTTPClient: private, HTTPHeader: header.Clone()})
	check(t, err)
	defer ws.CloseNow()
	check(t, wsjson.Write(ctx, ws, map[string]any{"type": "subscribe", "scope": map[string]string{"projectId": "site"}, "after": cursor}))
	var ready struct{ Type string }
	check(t, wsjson.Read(ctx, ws, &ready))
	if ready.Type != "ready" || reached.Load() < 2 {
		t.Fatal("expected independent live identity checks for HTTP and WebSocket")
	}
	t.Log("real WhoIs verified, private and operator HTTP 200, WebSocket ready")

	check(t, os.Remove(alias))
	start := time.Now()
	_, _, err = ws.Read(ctx)
	elapsed := time.Since(start)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation || missing.Load() == 0 {
		t.Fatalf("expected 1008 after socket loss, got %d", websocket.CloseStatus(err))
	}
	before := missing.Load()
	get(private, 403)
	if missing.Load() <= before {
		t.Fatal("new HTTP denial did not recheck WhoIs")
	}
	get(local, 200)
	if livePeerLogin(t, ctx, direct, ip, o.accessNode) != header.Get("Tailscale-User-Login") {
		t.Fatal("peer changed during outage")
	}
	t.Logf("isolated WhoIs ENOENT, WebSocket 1008 after %s, new private HTTP 403, operator HTTP 200, direct WhoIs healthy", elapsed.Round(time.Millisecond))
	check(t, os.Symlink(socket, alias))
	get(private, 200)
	t.Log("test alias restored, private HTTP 200")
}

func livePeerLogin(t *testing.T, ctx context.Context, client *http.Client, ip netip.Addr, node string) string {
	t.Helper()
	addr := netip.AddrPortFrom(ip, 1).String()
	req, err := http.NewRequestWithContext(ctx, "GET", "http://local-tailscaled.sock/localapi/v0/whois?addr="+url.QueryEscape(addr), nil)
	check(t, err)
	res, err := client.Do(req)
	if err != nil {
		t.Fatal("local tailscaled socket unavailable")
	}
	defer res.Body.Close()
	var id struct {
		Node        struct{ StableID string }
		UserProfile struct{ LoginName string }
	}
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&id) != nil ||
		id.Node.StableID != node || id.UserProfile.LoginName == "" {
		t.Fatal("WhoIs did not confirm the pinned peer and login")
	}
	return id.UserProfile.LoginName
}

func unixPanelClient(t *testing.T, path string, handler http.Handler) *http.Client {
	t.Helper()
	ln, err := net.Listen("unix", path)
	check(t, err)
	t.Cleanup(func() { ln.Close() })
	check(t, os.Chmod(path, 0600))
	check(t, checkSocket(ln))
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 3 * time.Second}
	go server.Serve(ln)
	t.Cleanup(func() { server.Close() })
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	t.Cleanup(client.CloseIdleConnections)
	return client
}
