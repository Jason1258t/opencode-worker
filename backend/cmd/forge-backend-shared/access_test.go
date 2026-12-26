package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
