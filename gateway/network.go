package gateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Probe struct {
	OK        bool   `json:"ok"`
	Detail    string `json:"detail"`
	LatencyMS int64  `json:"latencyMs"`
}

func auth(r *http.Request, c Connection, k string) {
	if c.Format == Messages {
		r.Header.Set("x-api-key", k)
		r.Header.Set("anthropic-version", "2023-06-01")
	} else {
		r.Header.Set("Authorization", "Bearer "+k)
	}
}
func (c Connection) checkCatalog(ctx context.Context) Probe {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	p := Probe{Detail: "missing_key_or_binding"}
	if key, e := c.key(); e == nil {
		p.Detail = c.probe(ctx, key)
		p.OK = p.Detail == "model_listed"
	}
	p.LatencyMS = time.Since(start).Milliseconds()
	return p
}
func (c Connection) probe(ctx context.Context, key string) string {
	cl, err := NewEgressClient(c.BaseURL)
	if err != nil {
		return "egress_denied"
	}
	defer cl.CloseIdleConnections()
	return c.probeCatalog(ctx, key, cl)
}

func (c Connection) probeCatalog(ctx context.Context, key string, cl *http.Client) string {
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
	HTTPStatus                                      int // Zero when no upstream response was observed.
	RequestID, CallID, Outcome, Model, ConnectionID string
	TTFTMs, OutputTokens                            *int64
	revision                                        int64
	target                                          [32]byte
	observed                                        time.Time
	reason                                          string
	delay                                           time.Duration
}
type Relay struct {
	BaseURL, Token string
	server         *http.Server
	clients        []*http.Client
}

func (r *Relay) Close() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if r.server.Shutdown(ctx) != nil {
		r.server.Close()
	}
	for _, client := range r.clients {
		client.CloseIdleConnections()
	}
}

// Start opens one short-lived loopback endpoint for a single model. The real
// credential never enters the executable's argv, config, or child environment.
func Start(ctx context.Context, c Connection, limit int64, observe func(Observation)) (*Relay, error) {
	return StartRoutes(ctx, []Connection{c}, limit, observe)
}

// StartRoutes pins the first successful route for the lifetime of the CLI.
// Only an explicit rejection (HTTP 429) of its first stateless request can move
// to the next operator-approved route. Never retry transport failures, tool
// continuations, partial streams or a request that may have taken effect.
func StartRoutes(ctx context.Context, routes []Connection, limit int64, observe func(Observation)) (*Relay, error) {
	return StartRoutesWithBudgetStop(ctx, routes, limit, observe, nil)
}

// StartRoutesWithBudgetStop also signals the first valid request refused by
// the local call limit. The final permitted call can still complete normally.
// stop runs under the relay lock and must not block or close the relay.
func StartRoutesWithBudgetStop(ctx context.Context, routes []Connection, limit int64, observe func(Observation), stop func()) (*Relay, error) {
	if len(routes) == 0 || limit < 1 {
		return nil, ErrInvalid
	}
	routes = append([]Connection(nil), routes...)
	c := routes[0]
	policy, err := LoadEgress()
	if err != nil {
		return nil, err
	}
	clients := make([]*http.Client, len(routes))
	keys := make([]string, len(routes))
	seen := map[string]bool{}
	for i, route := range routes {
		if !route.Enabled || route.Format != c.Format || seen[route.ID] {
			return nil, ErrInvalid
		}
		seen[route.ID] = true
		k, e := route.key()
		if e != nil {
			return nil, e
		}
		clients[i], e = policy.client(route.BaseURL, true)
		if e != nil {
			return nil, e
		}
		keys[i] = k
	}
	var serial sync.Mutex
	current := 0
	first := true
	blocked := false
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
		// A second request is never allowed to race the initial route choice.
		serial.Lock()
		defer serial.Unlock()
		if r.Context().Err() != nil {
			return
		}
		// A CLI may automatically retry errors, even after truncated streams.
		// Stop this session at the gateway boundary. Only an explicit first
		// request 429 failover below may advance to another provider.
		if blocked {
			deny(http.StatusConflict)
			return
		}
		portable := first && len(routes) > 1 && statelessRequest(b)
		first = false
		logical := rand.Text()
		callCtx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
		defer cancel()
		var res *http.Response
		var obs Observation
		report := func(target Connection, retryHeader string) {
			if observe == nil {
				return
			}
			obs.complete(target, retryHeader)
			// Only the relay's own context establishes timeout or cancellation.
			// No diagnosis from status text, provider bodies or elapsed time.
			if obs.Outcome == "unknown" {
				switch callCtx.Err() {
				case context.DeadlineExceeded:
					obs.reason = "deadline_exceeded"
				case context.Canceled:
					obs.reason = "canceled"
				}
			}
			observe(obs)
		}
		defer func() { blocked = obs.Outcome != "success" }()
		var started time.Time
		for {
			if budget.Add(-1) < 0 {
				// No upstream POST, so no inference observation or provider cooldown.
				if stop != nil {
					stop()
				}
				deny(429)
				return
			}
			target := routes[current]
			payload["model"], _ = json.Marshal(target.Model)
			b, e = json.Marshal(payload)
			if e != nil {
				deny(400)
				return
			}
			upstream := target.BaseURL + route
			if r.URL.RawQuery != "" {
				upstream += "?beta=true"
			}
			req, e := http.NewRequestWithContext(callCtx, "POST", upstream, bytes.NewReader(b))
			if e != nil {
				deny(400)
				return
			}
			auth(req, target, keys[current])
			req.Header.Set("Content-Type", "application/json")
			for _, h := range []string{"Accept", "Anthropic-Beta", "Anthropic-Version"} {
				if v := r.Header.Get(h); v != "" {
					req.Header.Set(h, v)
				}
			}
			obs = Observation{RequestID: logical, CallID: rand.Text(), Outcome: "unknown", Model: target.Model, ConnectionID: target.ID}
			started = time.Now()
			req.GetBody = nil // Never replay an inference body on a stale connection.
			res, e = clients[current].Do(req)
			if e != nil {
				report(target, "")
				deny(502)
				return
			}
			obs.HTTPStatus = res.StatusCode
			if res.StatusCode >= 200 && res.StatusCode < 300 {
				break
			}
			obs.Outcome = "error"
			if res.StatusCode == http.StatusTooManyRequests {
				// A truncated or streaming rejection isn't a safe replay point.
				n, readErr := io.Copy(io.Discard, io.LimitReader(res.Body, (1<<20)+1))
				if readErr != nil || n > 1<<20 || strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
					obs.Outcome = "unknown"
				}
			}
			res.Body.Close()
			report(target, res.Header.Get("Retry-After"))
			if res.StatusCode == 429 && obs.Outcome == "error" && portable && current+1 < len(routes) && budget.Load() > 0 && callCtx.Err() == nil {
				current++
				continue
			}
			code := res.StatusCode
			if code < 400 {
				code = 502
			}
			deny(code)
			return
		}
		defer res.Body.Close()
		defer report(routes[current], "")
		if res.StatusCode == http.StatusPartialContent {
			deny(502)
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
		meter := meter{start: started, obs: &obs, format: c.Format}
		controller := http.NewResponseController(w)
		meter.dispatch = func(event []byte) bool {
			if callCtx.Err() != nil {
				return false
			}
			n, err := w.Write(event)
			return err == nil && n == len(event) && controller.Flush() == nil && callCtx.Err() == nil
		}
		buf := make([]byte, 32<<10)
		for {
			n, err := res.Body.Read(buf)
			if n > 0 {
				if !stream {
					if written, e := w.Write(buf[:n]); e != nil || written != n {
						return
					}
				}
				if !meter.feed(buf[:n], stream) {
					return
				}
			}
			if err != nil {
				if err == io.EOF && callCtx.Err() == nil && (stream || controller.Flush() == nil) {
					meter.finish(stream)
				}
				return
			}
		}
	}
	srv := &http.Server{Handler: http.HandlerFunc(handle), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 30 * time.Second, BaseContext: func(net.Listener) context.Context { return ctx }}
	go srv.Serve(ln)
	return &Relay{base, token, srv, clients}, nil
}

// Decode strings so JSON escapes cannot hide tool results. The first request
// of a fresh CLI may itself be a continuation of an earlier conversation.
func statelessRequest(body []byte) bool {
	d := json.NewDecoder(bytes.NewReader(body))
	var previous string
	for {
		token, err := d.Token()
		if err != nil {
			return err == io.EOF
		}
		value, _ := token.(string)
		switch value {
		case "previous_response_id", "conversation", "tool_result", "tool_use", "tool_call_id", "tool_calls", "call_id", "function_call":
			return false
		}
		if strings.HasSuffix(value, "_call_output") || previous == "role" && (value == "tool" || value == "function") {
			return false
		}
		previous = value
	}
}
