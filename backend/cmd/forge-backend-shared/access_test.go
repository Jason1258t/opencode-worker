package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/backend"
	"forge.local/backend/demo"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type whoisStub func(*http.Request) (*http.Response, error)

func (f whoisStub) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestPrivatePanelOriginAndDevice(t *testing.T) {
	o := settings{accessHost: "office.example.ts.net:9443", accessNode: "n1234567", addr: "127.0.0.1:19090"}
	origin := "https://" + o.accessHost
	for _, tc := range []struct {
		name, method, from, device, login, ip string
		code                                  int
	}{
		{"read", "GET", "", "n1234567", "alice", "100.64.1.1", 200},
		{"write", "POST", origin, "n1234567", "alice", "100.64.1.1", 200},
		{"events", "GET", origin, "n1234567", "alice", "fd7a:115c:a1e0::10", 200},
		{"no-origin", "POST", "", "n1234567", "alice", "100.64.1.1", 403},
		{"cross-origin", "POST", "http://127.0.0.1:19090", "n1234567", "alice", "100.64.1.1", 403},
		{"wrong-node", "GET", "", "n7654321", "alice", "100.64.1.1", 403},
		{"wrong-user", "GET", "", "n1234567", "bob", "100.64.1.1", 403},
		{"ambiguous", "GET", "", "n1234567", "alice", "100.64.1.1,100.64.1.2", 403},
		{"duplicate", "GET", "", "n1234567", "alice", "100.64.1.1", 403},
		{"no-whois", "GET", "", "", "alice", "100.64.1.1", 403},
		{"foreign-host", "GET", "", "n1234567", "alice", "100.64.1.1", 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cl := &http.Client{Transport: whoisStub(func(r *http.Request) (*http.Response, error) {
				if r.URL.Host != "local-tailscaled.sock" || r.URL.Path != "/localapi/v0/whois" {
					t.Fatal("unexpected target")
				}
				if tc.device == "" {
					return nil, io.EOF
				}
				s := fmt.Sprintf(`{"Node":{"StableID":%q},"UserProfile":{"LoginName":"alice"}}`, tc.device)
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(s))}, nil
			})}
			route := "/api/v1/projects"
			if tc.name == "events" {
				route = "/api/v1/events"
			}
			req := httptest.NewRequest(tc.method, route, nil)
			req.Header.Set("X-Forwarded-Host", o.accessHost)
			req.Header.Set("X-Forwarded-For", tc.ip)
			req.Header.Set("X-Forwarded-Proto", "https")
			req.Header.Set("Tailscale-User-Login", tc.login)
			if tc.from != "" {
				req.Header.Set("Origin", tc.from)
			}
			if tc.name == "duplicate" {
				req.Header.Add("X-Forwarded-For", tc.ip)
			}
			if tc.name == "foreign-host" {
				req.Header.Set("X-Forwarded-Host", "attacker.invalid")
			}
			rec := httptest.NewRecorder()
			o.privatePanel(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Host != o.addr || r.Header.Get("Tailscale-User-Login") != "" || (tc.from != "" && r.Header.Get("Origin") != "http://"+o.addr) {
					t.Fatal("bad forwarding")
				}
				w.WriteHeader(200)
			}), cl, "http://"+o.addr).ServeHTTP(rec, req)
			if rec.Code != tc.code {
				t.Fatal(rec.Code)
			}
		})
	}
}

func TestAccessSocketRequiresGrant(t *testing.T) {
	o := settings{activated: true, local: true, data: t.TempDir(), addr: "127.0.0.1:19090", grpc: "127.0.0.1:0", events: "127.0.0.1:0"}
	cfg, _, err := o.config()
	check(t, err)
	req := httptest.NewRequest("GET", cfg.Origin+"/api/v1/events", nil)
	addr := &net.UnixAddr{Net: "unix", Name: accessPath}
	if cfg.Authenticate(req.WithContext(context.WithValue(req.Context(), http.LocalAddrContextKey, addr))) != "" {
		t.Fatal("access socket inherited local operator access")
	}
}

func TestPrivatePanelStreamRevocation(t *testing.T) {
	for _, reason := range []string{"node", "login", "revoked", "unavailable"} {
		t.Run(reason, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
			defer cancel()
			o := settings{accessHost: "office.example.ts.net:9443", accessNode: "n1234567", activated: true, local: true, data: t.TempDir(), addr: "127.0.0.1:19090", grpc: "127.0.0.1:0", events: "127.0.0.1:0"}
			cfg, _, err := o.config()
			check(t, err)
			tasks := demo.NewTasks()
			app, err := backend.New(cfg, tasks, tasks)
			check(t, err)
			defer app.Close()
			var revoked atomic.Bool
			var calls atomic.Int32
			ids := &http.Client{Transport: whoisStub(func(r *http.Request) (*http.Response, error) {
				calls.Add(1)
				if r.URL.Host != "local-tailscaled.sock" || r.URL.Query().Get("addr") != "100.64.1.1:1" || len(r.Header) != 0 {
					t.Error("unexpected Whois request")
					return nil, io.EOF
				}
				node, login, status := o.accessNode, "alice", 200
				if revoked.Load() {
					switch reason {
					case "node":
						node = "n7654321"
					case "login":
						login = "bob"
					case "revoked":
						status = 403
					case "unavailable":
						return nil, io.EOF
					}
				}
				body := fmt.Sprintf(`{"Node":{"StableID":%q},"UserProfile":{"LoginName":%q}}`, node, login)
				return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			private := o.privatePanel(app.Panel(), ids, cfg.Origin)
			// Only the local socket address is substituted. Exercise TLS and WebSocket upgrade.
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				addr := &net.UnixAddr{Net: "unix", Name: accessPath}
				private.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, addr)))
			}))
			defer srv.Close()
			header := http.Header{}
			header.Set("Origin", "https://"+o.accessHost)
			header.Set("X-Forwarded-Host", o.accessHost)
			header.Set("X-Forwarded-Proto", "https")
			header.Set("X-Forwarded-For", "100.64.1.1")
			header.Set("Tailscale-User-Login", "alice")
			get := func(want int) string {
				t.Helper()
				req, err := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/v1/projects/site/tasks", nil)
				check(t, err)
				req.Header = header.Clone()
				res, err := srv.Client().Do(req)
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
			cursor := get(200)
			ws, _, err := websocket.Dial(ctx, "wss://"+strings.TrimPrefix(srv.URL, "https://")+"/api/v1/events", &websocket.DialOptions{HTTPClient: srv.Client(), HTTPHeader: header.Clone()})
			check(t, err)
			defer ws.CloseNow()
			check(t, wsjson.Write(ctx, ws, map[string]any{"type": "subscribe", "scope": map[string]string{"projectId": "site"}, "after": cursor}))
			var ready struct{ Type string }
			check(t, wsjson.Read(ctx, ws, &ready))
			if ready.Type != "ready" || calls.Load() != 2 {
				t.Fatalf("unexpected subscription %s, Whois calls %d", ready.Type, calls.Load())
			}
			revoked.Store(true)
			get(403)
			_, _, err = ws.Read(ctx)
			if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
				t.Fatalf("expected 1008 after revocation, got %v", err)
			}
			if calls.Load() != 4 {
				t.Fatalf("unexpected Whois call count %d", calls.Load())
			}
		})
	}
}
