package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"syscall"
	"time"
)

// Only local root (tailscaled) may supply the forwarding headers. Never
// attach this handler to the local operator socket or a TCP listener.
const accessPath = "/run/forge-spirits-access.sock"

var tailHost = regexp.MustCompile(`^[a-z0-9-]+[.][a-z0-9-]+[.]ts[.]net:[1-9][0-9]{0,4}$`)
var nodeID = regexp.MustCompile(`^n[a-zA-Z0-9]{5,64}$`)

func rootSocket(path string) bool {
	st, err := os.Lstat(path)
	if err != nil {
		return false
	}
	stat, ok := st.Sys().(*syscall.Stat_t)
	return ok && stat.Uid == 0 && st.Mode().Perm() == 0600 && st.Mode()&os.ModeSocket != 0
}

func localWhois() *http.Client {
	return &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/tailscale/tailscaled.sock")
		},
		MaxConnsPerHost: 8, IdleConnTimeout: 30 * time.Second,
	}}
}

func (o settings) authorized(r *http.Request, ids *http.Client) bool {
	for _, k := range []string{"X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-For", "Tailscale-User-Login"} {
		if len(r.Header.Values(k)) != 1 {
			return false
		}
	}
	if r.Header.Get("X-Forwarded-Host") != o.accessHost || r.Header.Get("X-Forwarded-Proto") != "https" || r.Header.Get("Tailscale-User-Login") == "" {
		return false
	}
	ip, e := netip.ParseAddr(r.Header.Get("X-Forwarded-For"))
	if e != nil || ip.Zone() != "" || !(netip.MustParsePrefix("100.64.0.0/10").Contains(ip) || netip.MustParsePrefix("fd7a:115c:a1e0::/48").Contains(ip)) {
		return false
	}
	addr := netip.AddrPortFrom(ip, 1).String()
	req, e := http.NewRequestWithContext(r.Context(), "GET", "http://local-tailscaled.sock/localapi/v0/whois?addr="+url.QueryEscape(addr), nil)
	if e != nil {
		return false
	}
	resp, e := ids.Do(req)
	if e != nil {
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return false
	}
	var w struct {
		Node        struct{ StableID string }
		UserProfile struct{ LoginName string }
	}
	data, e := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return e == nil && json.Unmarshal(data, &w) == nil && w.Node.StableID == o.accessNode && w.UserProfile.LoginName == r.Header.Get("Tailscale-User-Login")
}

func (o settings) privatePanel(next http.Handler, ids *http.Client, localOrigin string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		origins := r.Header.Values("Origin")
		require := r.Method != "GET" && r.Method != "HEAD" || r.URL.Path == "/api/v1/events" || len(origins) != 0
		if (require && (len(origins) != 1 || origins[0] != "https://"+o.accessHost)) || !o.authorized(r, ids) {
			http.Error(w, "Forbidden", http.StatusForbidden)
			return
		}
		// Preserve the internal single-user Host and Origin checks. In particular
		// never manufacture an Origin for a request that had none.
		if len(origins) > 0 {
			r.Header.Set("Origin", localOrigin)
		}
		r.Host = o.addr
		for _, k := range []string{"X-Forwarded-Host", "X-Forwarded-For", "X-Forwarded-Proto", "Tailscale-User-Login", "Tailscale-User-Name", "Tailscale-User-Profile-Pic", "Forwarded"} {
			r.Header.Del(k)
		}
		next.ServeHTTP(w, r)
	})
}
