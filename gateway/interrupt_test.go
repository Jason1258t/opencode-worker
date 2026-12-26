package gateway

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestTerminalEventRequiresDispatch(t *testing.T) {
	for format, terminal := range map[string]string{
		Chat: "[DONE]", Messages: `{"type":"message_stop"}`, Responses: `{"type":"response.completed"}`,
	} {
		for _, ending := range []string{"", "\n", "\r\n", "\n \n", "\n\n", "\r\n\r\n"} {
			o := Observation{Outcome: "unknown"}
			m := meter{obs: &o, format: format}
			for _, b := range []byte("data: " + terminal + ending) {
				m.feed([]byte{b}, true)
			}
			m.finish(true)
			complete := ending == "\n\n" || ending == "\r\n\r\n"
			if (o.Outcome == "success") != complete {
				t.Errorf("format=%s ending=%q outcome=%s", format, ending, o.Outcome)
			}
		}
	}
}

func TestMultilineSSEUsage(t *testing.T) {
	o := Observation{Outcome: "unknown"}
	m := meter{obs: &o, format: Chat}
	m.feed([]byte("data: {\"usage\":\r\n: keepalive\r\ndata: {\"completion_tokens\":7}}\r\n\r\ndata: [DONE]\r\n\r\n"), true)
	m.finish(true)
	if o.Outcome != "success" || o.OutputTokens == nil || *o.OutputTokens != 7 {
		t.Fatal(o)
	}
}

// A complete tool call precedes the broken stream. One unused physical call
// remains, so blocking a retry cannot be attributed to the budget.
func TestStreamInterruptedAfterTool(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	for name, ending := range map[string]string{
		"missing":      "",
		"undispatched": "data: [DONE]\n",
		"reported":     "data: {\"error\":{}}\n\n",
		"event-error":  "event: error\ndata: {\"message\":\"halt\"}\n\ndata: [DONE]\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := calls.Add(1)
				if n == 1 {
					w.WriteHeader(429)
					return
				}
				if r.Header.Get("Authorization") != "Bearer backup-private" {
					t.Error("continuation changed provider")
				}
				w.Header().Set("Content-Type", "text/event-stream")
				if n == 2 {
					io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"id\":\"change\"}]}}]}\n\ndata: [DONE]\n\n")
					return
				}
				io.WriteString(w, "data: "+`{"choices":[{"delta":{"content":"partial"}}],"usage":{"completion_tokens":2}}`+"\n\n"+ending)
			}))
			defer server.Close()
			plan := []Connection{egressConnection(t, "primary", server.URL+"/v1"), egressConnection(t, "backup", server.URL+"/v1")}
			var events []Observation
			relay, err := StartRoutes(t.Context(), plan, 4, func(o Observation) { events = append(events, o) })
			if err != nil {
				t.Fatal(err)
			}
			defer relay.Close()
			post := func() int {
				req := httptest.NewRequest("POST", relay.BaseURL+"/chat/completions", strings.NewReader(`{"model":"primary","messages":[{"role":"tool","tool_call_id":"change","content":"ok"}]}`))
				req.Header.Set("Authorization", "Bearer "+relay.Token)
				w := httptest.NewRecorder()
				relay.server.Handler.ServeHTTP(w, req)
				return w.Code
			}
			if relayCall(relay) != 200 || post() != 200 || post() != 409 || calls.Load() != 3 || len(events) != 3 {
				t.Fatalf("physical=%d observations=%+v", calls.Load(), events)
			}
			a, b, c := events[0], events[1], events[2]
			want := "unknown"
			if name == "reported" || name == "event-error" {
				want = "error"
			}
			if a.RequestID != b.RequestID || b.RequestID == c.RequestID || a.CallID == b.CallID || a.CallID == c.CallID || b.CallID == c.CallID ||
				a.Outcome != "error" || b.Outcome != "success" || c.Outcome != want || c.TTFTMs == nil || c.OutputTokens != nil {
				t.Fatalf("invalid accounting: %+v", events)
			}
		})
	}
}
