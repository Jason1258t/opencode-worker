package gateway

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/iotest"
)

type streamTransport func(*http.Request) (*http.Response, error)

func (f streamTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type lastRead func() error

func (f lastRead) Read([]byte) (int, error) { return 0, f() }

type streamWriter struct {
	*httptest.ResponseRecorder
	failure string
	cancel  context.CancelFunc
}

func (w streamWriter) Write(b []byte) (int, error) {
	if w.Flushed && w.failure == "short-write" {
		return len(b) - 1, nil
	}
	return w.ResponseRecorder.Write(b)
}

func (w streamWriter) FlushError() error {
	if w.Flushed && w.failure == "cancel-flush" {
		w.cancel()
	}
	if w.Flushed && w.failure == "flush" {
		return io.ErrClosedPipe
	}
	w.Flush()
	return nil
}

// The last Read is the transport barrier. Inspect the client's actual bytes
// before allowing EOF, without relying on timers or TCP packet boundaries.
func TestTerminalDelivery(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	const first = ": hello\r\ndata: {}\r\n\r\n"
	for format, terminal := range map[string]string{
		Chat:      "data: [DONE]\r\n\r\n",
		Messages:  "event: message_stop\ndata: {\"type\":\"message_stop\"}\r\n\r\n",
		Responses: "event: response.completed\r\ndata: {\"type\":\r\ndata: \"response.completed\"}\n\n",
	} {
		for _, scenario := range []string{"delayed", "fragmented", "cancel", "truncated", "short-write", "flush", "cancel-flush", "duplicate", "trailing", "unfinished", "malformed", "invalid-utf8", "oversize", "tail-oversize", "partial-tail"} {
			t.Run(format+"/"+scenario, func(t *testing.T) {
				base := "http://127.0.0.1:1"
				if format != Messages {
					base += "/v1"
				}
				c := egressConnection(t, "primary", base)
				c.Format = format
				var events []Observation
				relay, err := Start(t.Context(), c, 2, func(o Observation) { events = append(events, o) })
				if err != nil {
					t.Fatal(err)
				}
				defer relay.Close()
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				w := streamWriter{httptest.NewRecorder(), scenario, cancel}
				body := first + terminal
				switch scenario {
				case "fragmented":
					body += ": keepalive\r\n\r\n\n"
				case "duplicate":
					body += terminal
				case "trailing":
					body += "data: {}\n\n"
				case "unfinished":
					body = strings.TrimSuffix(strings.TrimSuffix(body, "\n"), "\r")
				case "malformed":
					body = first + "data: {\n\n" + terminal
				case "invalid-utf8":
					body = first + "data: {\"text\":\"\xff\"}\n\n" + terminal
				case "partial-tail":
					body += ": keepalive\r"
				case "tail-oversize":
					body += ":" + strings.Repeat("x", maxEventBytes) + "\n"
				case "oversize":
					body = first + strings.Repeat(": ignored\n", 110000) + terminal
				}
				reads, calls := 0, 0
				relay.clients[0].Transport = streamTransport(func(req *http.Request) (*http.Response, error) {
					calls++
					req.Body.Close()
					var data io.Reader = strings.NewReader(body)
					if scenario == "fragmented" {
						data = iotest.OneByteReader(data)
					}
					gate := lastRead(func() error {
						reads++
						if !w.Flushed || w.Body.String() != first {
							t.Errorf("before EOF flushed=%t bytes=%d want %d", w.Flushed, w.Body.Len(), len(first))
						}
						switch scenario {
						case "cancel":
							cancel()
						case "truncated":
							return io.ErrUnexpectedEOF
						}
						return io.EOF
					})
					return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(io.MultiReader(data, gate))}, nil
				})
				send := func(ctx context.Context, w http.ResponseWriter) {
					route := map[string]string{Chat: "/chat/completions", Responses: "/responses", Messages: "/v1/messages"}[format]
					req := httptest.NewRequestWithContext(ctx, "POST", relay.BaseURL+route, strings.NewReader(`{"model":"primary"}`))
					req.Header.Set("Authorization", "Bearer "+relay.Token)
					relay.server.Handler.ServeHTTP(w, req)
				}
				send(ctx, w)
				if len(events) != 1 {
					t.Fatal(events)
				}
				if scenario == "delayed" || scenario == "fragmented" {
					if reads != 1 || events[0].Outcome != "success" || w.Body.String() != body {
						t.Fatalf("reads=%d event=%+v bytes=%d", reads, events[0], w.Body.Len())
					}
					return
				}
				retry := httptest.NewRecorder()
				send(t.Context(), retry)
				if events[0].Outcome != "unknown" || events[0].OutputTokens != nil || calls != 1 || retry.Code != 409 {
					t.Fatalf("calls=%d retry=%d events=%+v", calls, retry.Code, events)
				}
				if scenario != "flush" && scenario != "cancel-flush" && w.Body.String() != first {
					t.Fatalf("terminal bytes delivered on failure: %d", w.Body.Len())
				}
			})
		}
	}
}

func TestTerminalBufferIsPerEvent(t *testing.T) {
	event := []byte(":" + strings.Repeat("x", 64<<10) + "\r\n\r\n")
	obs := Observation{Outcome: "unknown"}
	sent := 0
	m := meter{obs: &obs, format: Chat, dispatch: func([]byte) bool { sent++; return true }}
	for i := 1; i <= 32; i++ {
		if !m.feed(event, true) || sent != i || len(m.pending) != 0 {
			t.Fatalf("event %d was buffered", i)
		}
	}
	if !m.feed([]byte("data: [DONE]\n\n"), true) || sent != 32 {
		t.Fatal("terminal delivered before EOF")
	}
	m.finish(true)
	if obs.Outcome != "success" || sent != 33 {
		t.Fatalf("sent=%d outcome=%s", sent, obs.Outcome)
	}
}
