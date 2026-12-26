package gateway

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func setRoutes(t *testing.T, routes map[string]string) string {
	t.Helper()
	data, err := json.Marshal(map[string]any{"routes": routes})
	name := filepath.Join(t.TempDir(), "egress.json")
	if err != nil || os.WriteFile(name, data, 0600) != nil {
		t.Fatal("write profile")
	}
	t.Setenv("FS_EGRESS_FILE", name)
	return name
}

func TestEgressPrivateAndExact(t *testing.T) {
	const base = "https://models.invalid/v1"
	t.Setenv("FS_EGRESS_FILE", "")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	direct := func(base string) {
		t.Helper()
		cl, err := NewEgressClient(base)
		if err != nil || cl.Transport.(*boundTransport).Proxy != nil {
			t.Fatal("unexpected proxy or denial", err)
		}
	}
	direct(base)
	file := setRoutes(t, map[string]string{base: "direct"})
	direct(base)
	direct("http://127.0.0.1:1234/v1")
	for _, other := range []string{base + "/", base + "extra", base + "/child", "https://models.invalid", "https://models.invalid:443/v1", "https://models.invalid.test/v1", "https://localhost/v1"} {
		if _, err := NewEgressClient(other); !errors.Is(err, ErrEgress) {
			t.Fatal("unlisted address accepted", other)
		}
	}
	cl, _ := NewEgressClient(base)
	for _, other := range []string{"https://other.invalid/v1/models", base + "extra/models", base + "/../other", base + "/%2e%2e/other", "http://models.invalid/v1"} {
		if _, err := cl.Get(other); !errors.Is(err, ErrEgress) {
			t.Fatal("client escaped base", other, err)
		}
	}
	deny := func() {
		t.Helper()
		if _, err := LoadEgress(); err != ErrEgress {
			t.Fatal("invalid configuration must fail without exposing input", err)
		}
	}
	if err := os.Chmod(file, 0644); err != nil {
		t.Fatal(err)
	}
	deny()
	if err := os.Chmod(file, 0600); err != nil {
		t.Fatal(err)
	}
	link := file + ".link"
	if err := os.Symlink(file, link); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"relative.json", link, file + ".missing", filepath.Dir(file)} {
		t.Setenv("FS_EGRESS_FILE", name)
		deny()
	}
	t.Setenv("FS_EGRESS_FILE", file)
	for _, data := range []string{
		`{}`, `{"routes":null}`, `{"routes":{}}{}`, `{"routes":{},"routes":{}}`, `{"routes":{},"other":true}`,
		`{"routes":{"https://x.invalid":"direct","https://x.invalid":"direct"}}`,
		`{"routes":{"http://x.invalid":"direct"}}`,
		`{"routes":{"http://127.0.0.1:1234":"http://127.0.0.1:123"}}`,
		`{"routes":{"https://x.invalid":"http://name:secret@127.0.0.1:123"}}`,
		`{"routes":{"https://x.invalid":"socks5://127.0.0.1:123/path"}}`,
		`{"routes":{"https://x.invalid":"socks4://127.0.0.1:123"}}`,
		`{"routes":{"https://x.invalid":"http://127.0.0.1:0"}}`,
		`{"routes":{}}` + strings.Repeat(" ", 8200),
	} {
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		deny()
	}
}

// Issue an ephemeral certificate for a non-resolving name. Only the test
// clients below trust it. The two proxies forward encrypted bytes to loopback.
func modelOrigin(t *testing.T, h http.Handler) (string, *x509.CertPool) {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{"models.invalid"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(parsed)
	s := httptest.NewUnstartedServer(h)
	s.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	s.StartTLS()
	t.Cleanup(s.Close)
	return s.Listener.Addr().String(), roots
}

func tunnel(t *testing.T, scheme, origin string) (string, *atomic.Int32) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var count atomic.Int32
	var wg sync.WaitGroup
	t.Cleanup(func() { ln.Close(); wg.Wait() })
	wg.Go(func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			count.Add(1)
			wg.Go(func() {
				defer conn.Close()
				conn.SetDeadline(time.Now().Add(10 * time.Second))
				if scheme == "http" {
					r, err := http.ReadRequest(bufio.NewReader(conn))
					if err != nil || r.Method != "CONNECT" || r.Host != "models.invalid:443" || r.RequestURI != r.Host || r.ContentLength != 0 {
						t.Error("expected a host-only CONNECT")
						return
					}
					for k := range r.Header {
						if k != "User-Agent" {
							t.Error("unexpected CONNECT header", k)
							return
						}
					}
					io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
				} else {
					// No credentials, ATYP=domain and port 443 in network order.
					expect := func(b []byte) bool {
						got := make([]byte, len(b))
						_, err := io.ReadFull(conn, got)
						return err == nil && bytes.Equal(got, b)
					}
					if !expect([]byte{5, 1, 0}) {
						t.Error("unexpected SOCKS authentication")
						return
					}
					conn.Write([]byte{5, 0})
					if !expect([]byte("\x05\x01\x00\x03\x0emodels.invalid\x01\xbb")) {
						t.Error("SOCKS must resolve the domain")
						return
					}
					conn.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 1})
				}
				dst, err := net.DialTimeout("tcp", origin, time.Second)
				if err != nil {
					t.Error(err)
					return
				}
				defer dst.Close()
				dst.SetDeadline(time.Now().Add(10 * time.Second))
				wg.Go(func() { io.Copy(conn, dst) })
				io.Copy(dst, conn)
			})
		}
	})
	return scheme + "://" + ln.Addr().String(), &count
}

func egressConnection(t *testing.T, id, base string) Connection {
	t.Helper()
	name := "FS_FAKE_" + id
	t.Setenv(name, id+"-private")
	t.Setenv(name+"_BASE_URL", base)
	return Connection{ID: id, Fields: Fields{Name: id, Format: Chat, BaseURL: base, KeyRef: "env:" + name, Model: id, Enabled: true}}
}

func relayCall(r *Relay) int {
	req := httptest.NewRequest("POST", r.BaseURL+"/chat/completions", strings.NewReader(`{"model":"primary"}`))
	req.Header.Set("Authorization", "Bearer "+r.Token)
	reply := httptest.NewRecorder()
	r.server.Handler.ServeHTTP(reply, req)
	return reply.Code
}

func TestEgressCatalogAndInference(t *testing.T) {
	var posts atomic.Int32
	origin, roots := modelOrigin(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(r.URL.Path, "/")
		if len(parts) < 4 || r.Header.Get("Authorization") != "Bearer "+parts[1]+"-private" || r.TLS.ServerName != "models.invalid" {
			t.Error("wrong credential or TLS target")
			w.WriteHeader(403)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Method == "GET" && parts[3] == "models" {
			fmt.Fprintf(w, `{"data":[{"id":%q}]}`, parts[1])
			return
		}
		posts.Add(1)
		if parts[1] == "primary" {
			w.WriteHeader(429)
			return
		}
		io.WriteString(w, `{"choices":[]}`)
	}))
	h, hits := tunnel(t, "http", origin)
	s, socks := tunnel(t, "socks5", origin)
	first := egressConnection(t, "primary", "https://models.invalid/primary/v1")
	second := egressConnection(t, "backup", "https://models.invalid/backup/v1")
	setRoutes(t, map[string]string{first.BaseURL: h, second.BaseURL: s})
	for _, c := range []Connection{first, second} {
		cl, err := NewEgressClient(c.BaseURL)
		if err != nil {
			t.Fatal(err)
		}
		cl.Transport.(*boundTransport).TLSClientConfig = &tls.Config{RootCAs: roots}
		got := c.probeCatalog(t.Context(), c.ID+"-private", cl)
		cl.CloseIdleConnections()
		if got != "model_listed" {
			t.Fatal(got)
		}
	}
	r, err := StartRoutes(t.Context(), []Connection{first, second}, 2, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	for _, cl := range r.clients {
		if got := cl.Transport.(*boundTransport).ResponseHeaderTimeout; got != 3*time.Minute {
			t.Fatalf("proxied inference header timeout = %v", got)
		}
		cl.Transport.(*boundTransport).TLSClientConfig = &tls.Config{RootCAs: roots}
	}
	setRoutes(t, map[string]string{}) // running relay keeps its original snapshot
	if code := relayCall(r); code != 200 || posts.Load() != 2 || hits.Load() != 2 || socks.Load() != 2 {
		t.Fatal(code, posts.Load(), hits.Load(), socks.Load())
	}
	if first.probe(t.Context(), "synthetic") != "egress_denied" {
		t.Fatal("did not refresh catalog policy")
	}
	if _, err := Start(t.Context(), first, 1, nil); err != ErrEgress {
		t.Fatal("missing route permitted", err)
	}
}

func TestEgressNoDirectOrModelFallback(t *testing.T) {
	var escaped atomic.Int32
	unexpected := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { escaped.Add(1); w.WriteHeader(200) })
	origin := httptest.NewTLSServer(unexpected)
	defer origin.Close()
	backup := httptest.NewServer(unexpected)
	defer backup.Close()
	first := egressConnection(t, "primary", origin.URL+"/v1")
	second := egressConnection(t, "backup", backup.URL+"/v1")
	var connects atomic.Int32
	refusal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connects.Add(1)
		if r.Method != "CONNECT" || r.Header.Get("Authorization") != "" || r.Header.Get("X-Api-Key") != "" || r.Header.Get("Proxy-Authorization") != "" {
			t.Error("credential or upstream request reached proxy")
		}
		// A proxy limit is a transport failure, never an upstream 429.
		w.WriteHeader(429)
	}))
	defer refusal.Close()
	closed, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := closed.Addr().String()
	closed.Close()
	for _, via := range []string{refusal.URL, "http://" + addr, "socks5://" + addr} {
		setRoutes(t, map[string]string{first.BaseURL: via})
		var observations []Observation
		r, err := StartRoutes(t.Context(), []Connection{first, second}, 2, func(o Observation) { observations = append(observations, o) })
		if err != nil {
			t.Fatal(err)
		}
		r.clients[0].Transport.(*boundTransport).TLSClientConfig = origin.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
		if relayCall(r) != 502 || relayCall(r) != 409 || len(observations) != 1 || observations[0].HTTPStatus != 0 || observations[0].Outcome != "unknown" {
			t.Error("transport failure retried or misclassified", observations)
		}
		r.Close()
	}
	if connects.Load() != 1 || escaped.Load() != 0 {
		t.Fatal("unexpected attempts", connects.Load(), escaped.Load())
	}
	setRoutes(t, map[string]string{first.BaseURL: refusal.URL})
	// Only the existing single catalog GET retry is allowed.
	if got := first.probe(t.Context(), "fixture"); got != "unreachable" || connects.Load() != 3 || escaped.Load() != 0 {
		t.Fatal(got, connects.Load(), escaped.Load())
	}
}

func TestEgressRefusesRedirects(t *testing.T) {
	var leaked, requests atomic.Int32
	sink := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { leaked.Add(1) }))
	defer sink.Close()
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		http.Redirect(w, r, sink.URL+"/capture", http.StatusTemporaryRedirect)
	}))
	defer source.Close()
	t.Setenv("HTTP_PROXY", sink.URL)
	t.Setenv("HTTPS_PROXY", sink.URL)
	setRoutes(t, map[string]string{})
	c := egressConnection(t, "primary", source.URL+"/v1")
	if got := c.probe(t.Context(), "primary-private"); got != "catalog_error" {
		t.Fatal(got)
	}
	r, err := Start(t.Context(), c, 2, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if relayCall(r) != 502 || relayCall(r) != 409 || leaked.Load() != 0 || requests.Load() != 2 {
		t.Fatal("redirect followed or replayed")
	}
}

func TestColdLocalModelBudget(t *testing.T) {
	p := &Egress{unrestricted: true}
	for base, want := range map[string]time.Duration{
		"http://127.0.0.1:11434/v1":     4 * time.Minute,
		"https://models.example.org/v1": 90 * time.Second,
	} {
		cl, err := p.Client(base)
		if err != nil {
			t.Fatal(err)
		}
		if got := cl.Transport.(*boundTransport).ResponseHeaderTimeout; got != want {
			t.Fatalf("%s timeout %s", base, got)
		}
	}
}

func TestEgressBeforeLaunch(t *testing.T) {
	ctx := t.Context()
	l, err := Open(filepath.Join(t.TempDir(), "library.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	var contacts atomic.Int32
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		contacts.Add(1)
		w.WriteHeader(403)
	}))
	defer proxy.Close()
	ids := []string{"primary", "backup"}
	for _, id := range ids {
		c := egressConnection(t, id, "https://models.invalid/"+id+"/v1")
		if _, err := l.Change(ctx, "owner", id, id, c.Fields, false); err != nil {
			t.Fatal(err)
		}
	}
	route := Route{ID: "writer", Harness: "opencode", Connections: ids, FallbackOnLimit: true, MaxCalls: 1, TimeoutSeconds: 30}
	if _, err := l.ChangeRoute(ctx, "owner", "approve", route, false); err != nil {
		t.Fatal(err)
	}
	file := setRoutes(t, map[string]string{"https://models.invalid/backup/v1": proxy.URL})
	if c, err := l.Select(ctx, route.Harness, ids); err != nil || c.ID != "backup" {
		t.Fatal(c.ID, err)
	}
	if _, plan, err := l.ResolveRoute(ctx, route.ID); err != nil || len(plan) != 1 || plan[0].ID != "backup" {
		t.Fatal("egress denial before dispatch", err)
	}
	if err := os.WriteFile(file, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Select(ctx, route.Harness, ids); err != ErrEgress {
		t.Fatal("malformed policy accepted", err)
	}
	if _, _, err := l.ResolveRoute(ctx, route.ID); err != ErrEgress {
		t.Fatal("malformed policy accepted", err)
	}
	if contacts.Load() != 0 {
		t.Fatal("selection opened a tunnel")
	}
}
