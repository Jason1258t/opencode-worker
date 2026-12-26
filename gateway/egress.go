package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// ErrEgress deliberately omits profile paths, upstreams and proxy addresses.
var ErrEgress = errors.New("egress policy unavailable or upstream denied")

// Egress is an immutable snapshot. The zero value denies external destinations.
type Egress struct {
	unrestricted bool
	routes       map[string]*url.URL // nil value means explicitly direct
}

// LoadEgress reads only FS_EGRESS_FILE. An unset or empty variable preserves
// the original direct connections, independent of ambient proxy settings.
func LoadEgress() (*Egress, error) {
	file := os.Getenv("FS_EGRESS_FILE")
	if file == "" {
		return &Egress{unrestricted: true}, nil
	}
	// Reuse the private descriptor checks and reject truncated input.
	raw := privateKey(file)
	if len(raw) == 0 || len(raw) > 8192 || !utf8.ValidString(raw) {
		return nil, ErrEgress
	}
	// Exactly {"routes":{...}}. Decoding to a map would silently overwrite
	// duplicate upstreams, including escaped spellings of the same key.
	d := json.NewDecoder(strings.NewReader(raw))
	token := func(want any) bool {
		got, err := d.Token()
		return err == nil && got == want
	}
	if !token(json.Delim('{')) || !token("routes") || !token(json.Delim('{')) {
		return nil, ErrEgress
	}
	p := &Egress{routes: make(map[string]*url.URL)}
	for d.More() {
		k, err := d.Token()
		base, ok := k.(string)
		var via string
		if err != nil || !ok || d.Decode(&via) != nil {
			return nil, ErrEgress
		}
		u := upstreamURL(base)
		if _, exists := p.routes[base]; exists || u == nil {
			return nil, ErrEgress
		}
		if via == "direct" {
			p.routes[base] = nil
			continue
		}
		// Plain HTTP forwarding would expose the upstream headers to the proxy.
		proxy, err := url.Parse(via)
		if u.Scheme != "https" || err != nil || (proxy.Scheme != "http" && proxy.Scheme != "socks5") ||
			proxy.Hostname() == "" || via != proxy.Scheme+"://"+proxy.Host || !validPort(proxy.Port()) {
			return nil, ErrEgress
		}
		p.routes[base] = proxy
	}
	if !token(json.Delim('}')) || !token(json.Delim('}')) {
		return nil, ErrEgress
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, ErrEgress
	}
	return p, nil
}

func validPort(port string) bool {
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n != 0
}

func upstreamURL(base string) *url.URL {
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" || u.User != nil || len(base) > 1024 ||
		strings.ContainsAny(base, "?#%\\ \r\n\t") || strings.HasSuffix(u.Host, ":") ||
		u.Port() != "" && !validPort(u.Port()) || u.Path != "" && path.Clean(u.Path) != u.Path {
		return nil
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (net.ParseIP(u.Hostname()).IsLoopback() || u.Hostname() == "localhost")) {
		return nil
	}
	return u
}

// NewEgressClient loads the current policy for one upstream. For multiple
// upstreams in one operation use LoadEgress once and call Client per base.
func NewEgressClient(base string) (*http.Client, error) {
	p, err := LoadEgress()
	if err != nil {
		return nil, err
	}
	return p.Client(base)
}

// destination checks admission without opening a socket or resolving DNS.
func (p *Egress) destination(base string) (upstream, proxy *url.URL) {
	u := upstreamURL(base)
	if u == nil || p == nil {
		return nil, nil
	}
	proxy, listed := p.routes[base]
	if !listed && !p.unrestricted && u.Hostname() != "127.0.0.1" {
		return nil, nil
	}
	return u, proxy
}

// Client selects the full base URL, including its path, before any network
// operation. Callers must bound the request context and close idle connections.
func (p *Egress) Client(base string) (*http.Client, error) {
	return p.client(base, false)
}

func (p *Egress) client(base string, inference bool) (*http.Client, error) {
	u, proxy := p.destination(base)
	if u == nil {
		return nil, ErrEgress
	}
	dial := (&net.Dialer{Timeout: 6 * time.Second}).DialContext
	tr := &http.Transport{
		DialContext: dial, TLSHandshakeTimeout: 6 * time.Second,
		ResponseHeaderTimeout: 90 * time.Second, IdleConnTimeout: 15 * time.Second, MaxConnsPerHost: 4,
	}
	if proxy != nil && inference {
		// Queued cloud requests may take longer than 90 s before the first
		// token. Keep the existing per-request and session contexts.
		tr.ResponseHeaderTimeout = 3 * time.Minute
	}
	if proxy == nil && net.ParseIP(u.Hostname()).IsLoopback() {
		// Cold local models can take over 90 s to load before streaming.
		// Tighter request, catalog and session deadlines still take precedence.
		tr.ResponseHeaderTimeout = 4 * time.Minute
	}
	if proxy != nil {
		// net/http uses CONNECT for HTTPS and passes the target name to SOCKS5.
		// Nothing from the model request is added to the tunnel handshake.
		tr.Proxy = http.ProxyURL(proxy)
		tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := dial(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			// A stalled proxy handshake precedes both TLS and response timeouts.
			if err = conn.SetDeadline(time.Now().Add(6 * time.Second)); err != nil {
				conn.Close()
				return nil, err
			}
			return conn, nil
		}
	}
	return &http.Client{Transport: &boundTransport{tr, u}, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}, nil
}

type boundTransport struct {
	*http.Transport
	base *url.URL
}

func (t *boundTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	u := r.URL
	prefix := strings.TrimSuffix(t.base.Path, "/")
	if u.Scheme != t.base.Scheme || u.Host != t.base.Host || u.User != nil || u.Opaque != "" ||
		(r.Host != "" && r.Host != u.Host) {
		return nil, ErrEgress
	}
	// Compare decoded path components so "/v10" and "/v1/../other" cannot
	// use a client authorized for "/v1".
	requestPath := strings.TrimSuffix(u.Path, "/")
	if strings.Contains(u.Path, "\\") || (requestPath != "" && path.Clean(requestPath) != requestPath) ||
		(requestPath != prefix && !strings.HasPrefix(requestPath, prefix+"/")) {
		return nil, ErrEgress
	}
	if t.Proxy != nil {
		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
			if !info.Reused {
				// The tunnel and verified TLS handshake are complete. Preserve
				// the caller's full stream budget.
				info.Conn.SetDeadline(time.Time{})
			}
		}}
		r = r.WithContext(httptrace.WithClientTrace(r.Context(), trace))
	}
	return t.Transport.RoundTrip(r)
}
