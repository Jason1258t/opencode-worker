package gateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
)

type Probe struct {
	OK        bool   `json:"ok"`
	Detail    string `json:"detail"`
	LatencyMS int64  `json:"latencyMs"`
}

func client() *http.Client {
	// No ambient proxy, cookies, redirect forwarding or automatic POST retries.
	return &http.Client{Transport: &http.Transport{DialContext: (&net.Dialer{Timeout: 6 * time.Second}).DialContext, TLSHandshakeTimeout: 6 * time.Second, ResponseHeaderTimeout: 90 * time.Second, IdleConnTimeout: 15 * time.Second, MaxConnsPerHost: 4}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}
func auth(r *http.Request, c Connection, k string) {
	if c.Format == Messages {
		r.Header.Set("x-api-key", k)
		r.Header.Set("anthropic-version", "2023-06-01")
	} else {
		r.Header.Set("Authorization", "Bearer "+k)
	}
}
func (l *Library) Test(ctx context.Context, id string, revision int64) (Probe, error) {
	c, e := l.Get(ctx, id)
	if e != nil {
		return Probe{}, e
	}
	if revision != c.Revision {
		return Probe{}, ErrConflict
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	p := Probe{Detail: "missing_key_or_binding"}
	if key, e := c.key(); e == nil {
		p.Detail = c.probe(ctx, key)
		p.OK = p.Detail == "model_listed"
	}
	p.LatencyMS = time.Since(start).Milliseconds()
	b, _ := json.Marshal(p)
	_, e = l.db.ExecContext(ctx, "INSERT OR REPLACE INTO fs_health VALUES(?,?,?,?)", id, c.Revision, time.Now().Unix(), b)
	return p, e
}
func (c Connection) probe(ctx context.Context, key string) string {
	cl := client()
	defer cl.CloseIdleConnections()
	path := "/models"
	if c.Format == Messages {
		path = "/v1/models"
	}
	for i := 0; i < 2; i++ {
		if i > 0 {
			select {
			case <-time.After(150 * time.Millisecond):
			case <-ctx.Done():
				return "unreachable"
			}
		}
		r, e := http.NewRequestWithContext(ctx, "GET", c.BaseURL+path, nil)
		if e != nil {
			return "invalid_url"
		}
		auth(r, c, key)
		resp, e := cl.Do(r)
		if e != nil {
			continue
		}
		b, e := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		resp.Body.Close()
		switch resp.StatusCode {
		case 401, 403:
			return "denied"
		case 429:
			return "rate_limited"
		case 404, 405:
			return "catalog_unsupported"
		case 502, 503, 504:
			continue
		case 200:
			var body struct {
				Data []struct {
					ID string `json:"id"`
				} `json:"data"`
			}
			if e != nil || json.Unmarshal(b, &body) != nil || body.Data == nil {
				return "invalid_catalog"
			}
			for _, m := range body.Data {
				if m.ID == c.Model {
					return "model_listed"
				}
			}
			return "model_not_listed"
		default:
			return "catalog_error"
		}
	}
	return "unreachable"
}

// Observation intentionally contains no prompts, output, headers or URLs.
type Observation struct {
	RequestID, CallID, Outcome string
	TTFTMs, OutputTokens       *int64
}
type Relay struct {
	BaseURL, Token string
	server         *http.Server
	client         *http.Client
}

func (r *Relay) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if r.server.Shutdown(ctx) != nil {
		r.server.Close()
	}
	r.client.CloseIdleConnections()
}

// Start opens one short-lived loopback endpoint for a single model. The real
// credential never enters the executable's argv, config, or child environment.
func Start(ctx context.Context, c Connection, limit int64, observe func(Observation)) (*Relay, error) {
	if !c.Enabled || limit < 1 {
		return nil, ErrInvalid
	}
	k, e := c.key()
	if e != nil {
		return nil, e
	}
	ln, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		return nil, e
	}
	base := "http://" + ln.Addr().String()
	route := map[string]string{Chat: "/chat/completions", Responses: "/responses", Messages: "/v1/messages"}[c.Format]
	localPath := route
	if c.Format != Messages {
		base += "/v1"
		localPath = "/v1" + route
	}
	token := rand.Text()
	cl := client()
	var budget atomic.Int64
	budget.Store(limit)
	handle := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		deny := func(code int) { http.Error(w, http.StatusText(code), code) }
		if r.Host != ln.Addr().String() || r.Method != "POST" || r.URL.Path != localPath || r.Header.Get("Origin") != "" || r.URL.RawQuery != "" && !(c.Format == Messages && r.URL.RawQuery == "beta=true") {
			deny(403)
			return
		}
		supplied := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if c.Format == Messages && r.Header.Get("x-api-key") != "" {
			supplied = r.Header.Get("x-api-key")
		}
		if subtle.ConstantTimeCompare([]byte(supplied), []byte(token)) != 1 {
			deny(401)
			return
		}
		if r.Header.Get("Content-Encoding") != "" {
			deny(415)
			return
		}
		b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<20))
		if e != nil {
			deny(413)
			return
		}
		var payload map[string]json.RawMessage
		var model string
		if json.Unmarshal(b, &payload) != nil || json.Unmarshal(payload["model"], &model) != nil || model != c.Model {
			deny(400)
			return
		}
		// Normalize duplicate JSON keys before routing to the pinned model.
		b, e = json.Marshal(payload)
		if e != nil {
			deny(400)
			return
		}
		if budget.Add(-1) < 0 {
			deny(429)
			return
		}
		upstream := c.BaseURL + route
		if r.URL.RawQuery != "" {
			upstream += "?beta=true"
		}
		callCtx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		req, e := http.NewRequestWithContext(callCtx, "POST", upstream, bytes.NewReader(b))
		if e != nil {
			deny(400)
			return
		}
		auth(req, c, k)
		req.Header.Set("Content-Type", "application/json")
		for _, h := range []string{"Accept", "Anthropic-Beta", "Anthropic-Version"} {
			if v := r.Header.Get(h); v != "" {
				req.Header.Set(h, v)
			}
		}
		obs := Observation{RequestID: rand.Text(), CallID: rand.Text(), Outcome: "unknown"}
		if observe != nil {
			defer func() { observe(obs) }()
		}
		started := time.Now()
		res, e := cl.Do(req)
		if e != nil {
			deny(502)
			return
		}
		defer res.Body.Close()
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			obs.Outcome = "error"
			code := res.StatusCode
			if code < 400 {
				code = 502
			}
			deny(code)
			return
		}
		ct := res.Header.Get("Content-Type")
		stream := strings.HasPrefix(ct, "text/event-stream")
		if !stream && !strings.HasPrefix(ct, "application/json") {
			deny(502)
			return
		}
		w.Header().Set("Content-Type", ct)
		w.WriteHeader(res.StatusCode)
		meter := meter{start: started, obs: &obs}
		buf := make([]byte, 32<<10)
		for {
			n, err := res.Body.Read(buf)
			if n > 0 {
				if _, e = w.Write(buf[:n]); e != nil {
					return
				}
				if stream {
					http.NewResponseController(w).Flush()
				}
				meter.feed(buf[:n], stream)
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					meter.finish(stream)
				}
				return
			}
		}
	}
	srv := &http.Server{Handler: http.HandlerFunc(handle), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 30 * time.Second, BaseContext: func(net.Listener) context.Context { return ctx }}
	go srv.Serve(ln)
	return &Relay{base, token, srv, cl}, nil
}
