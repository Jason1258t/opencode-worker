package harness

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/gateway"
)

func TestCompatibleGateway(t *testing.T) {
	for _, format := range []string{chat, responses, messages, "invalid"} {
		for id := range binaries {
			if Compatible(id, format) != slices.Contains(gateway.Supported(format), id) {
				t.Fatalf("inconsistent route %s %s", id, format)
			}
		}
	}
}

// Run only in a clean environment with outbound traffic restricted to loopback.
// Real local executables are used with a synthetic credential and SSE responses.
func TestLocalCLI(t *testing.T) {
	if os.Getenv("FORGE_TEST_HARNESSES") != "1" {
		t.Skip("opt in to installed CLI checks")
	}
	for _, id := range []string{"opencode", "deepseek", "claude-code", "codex"} {
		for _, format := range []string{chat, responses, messages} {
			if !Compatible(id, format) {
				continue
			}
			t.Run(id+"/"+format, func(t *testing.T) {
				var calls atomic.Int32
				const key = "local-synthetic-credential"
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					var body struct {
						Model  string
						Stream bool
					}
					expected := map[string]string{chat: "/v1/chat/completions", responses: "/v1/responses", messages: "/v1/messages"}[format]
					credential := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
					if format == messages {
						credential = r.Header.Get("X-Api-Key")
					}
					if r.Method != "POST" || r.URL.Path != expected || r.Header.Get("Content-Encoding") != "" || credential != key || json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != "fixture" || !body.Stream {
						t.Errorf("wrong request method=%s path=%s model=%s", r.Method, r.URL.Path, body.Model)
						w.WriteHeader(400)
						return
					}
					w.Header().Set("Content-Type", "text/event-stream")
					for _, chunk := range strings.Split(strings.TrimSpace(sse[format]), "\n") {
						var obj struct{ Type string }
						if format != chat {
							if err := json.Unmarshal([]byte(chunk), &obj); err != nil {
								t.Error(err)
								return
							}
							fmt.Fprintf(w, "event: %s\n", obj.Type)
						}
						fmt.Fprintf(w, "data: %s\n\n", chunk)
					}
				}))
				defer srv.Close()
				url := srv.URL
				if format != messages {
					url += "/v1"
				}
				t.Setenv("UPSTREAM", key)
				t.Setenv("UPSTREAM_BASE_URL", url)
				conn := gateway.Connection{ID: "forge", Fields: gateway.Fields{
					Name: "Fixture", BaseURL: url, Format: format, Model: "fixture", Enabled: true, KeyRef: "env:UPSTREAM",
				}}
				if bin := os.Getenv("FORGE_TEST_HARNESS_BIN"); bin != "" {
					checkHarnessBinary(t, bin, id, conn, key)
					if calls.Load() != 1 {
						t.Fatalf("unexpected upstream calls: %d", calls.Load())
					}
					return
				}
				var complete atomic.Bool
				relay, err := gateway.Start(t.Context(), conn, 1, func(o gateway.Observation) {
					complete.Store(o.Outcome == "success" && o.TTFTMs != nil && o.RequestID != "" && o.CallID != "")
				})
				if err != nil {
					t.Fatal(err)
				}

				cfg := Config{ID: id, Format: format, BaseURL: relay.BaseURL, APIKey: relay.Token, Model: "fixture", Dir: t.TempDir(), Isolate: os.Getenv("FORGE_TEST_ISOLATE") == "1"}
				if id == "deepseek" {
					cfg.Binary = os.Getenv("FORGE_TEST_DSH")
				}
				var out, diag bytes.Buffer
				ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
				defer cancel()
				err = Run(ctx, cfg, "Reply using the test server.", &out, &diag)
				relay.Close()
				if strings.Contains(out.String()+diag.String(), key) || strings.Contains(out.String()+diag.String(), relay.Token) {
					t.Fatal("credential leaked in CLI output")
				}
				if err != nil || !complete.Load() || calls.Load() != 1 || !strings.Contains(out.String(), "LOCAL_OK") {
					t.Fatalf("calls=%d err=%v output=%q diag=%q", calls.Load(), err, out.String()[:min(out.Len(), 800)], diag.String()[:min(diag.Len(), 500)])
				}
			})
		}
	}
}

// Exercise the installed entry point, including its own relay and library,
// without sharing a real user database or credentials with the subprocess.
func checkHarnessBinary(t *testing.T, bin, id string, conn gateway.Connection, key string) {
	t.Helper()
	if !filepath.IsAbs(bin) {
		t.Fatal("expected absolute forge-harness binary path")
	}
	db := filepath.Join(t.TempDir(), "library.db")
	lib, err := gateway.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	_, err = lib.Change(t.Context(), "fixture", "save-fixture", conn.ID, conn.Fields, false)
	lib.Close()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	args := []string{"-isolate", "-db", db, "-connection", conn.ID, "-harness", id, "-max-calls", "1", "-timeout", "30s", "-origin", "demo", "-dir", t.TempDir()}
	if dsh := os.Getenv("FORGE_TEST_DSH"); id == "deepseek" && dsh != "" {
		args = append(args, "-binary", dsh)
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir(), "UPSTREAM=" + key, "UPSTREAM_BASE_URL=" + conn.BaseURL}
	cmd.Stdin = strings.NewReader("Reply using the test server.")
	var out, diag bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &diag
	err = cmd.Run()
	if strings.Contains(out.String()+diag.String(), key) {
		t.Fatal("upstream credential in command output")
	}
	if err != nil || !strings.Contains(out.String(), "LOCAL_OK") {
		t.Fatalf("forge-harness: %v diag=%q", err, diag.String()[:min(diag.Len(), 500)])
	}
}

var sse = map[string]string{
	chat: `{"id":"chatcmpl-demo","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"LOCAL_OK"},"finish_reason":null}]}
{"id":"chatcmpl-demo","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}
[DONE]`,
	messages: `{"type":"message_start","message":{"id":"msg_demo","type":"message","role":"assistant","content":[],"model":"fixture","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}
{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}
{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"LOCAL_OK"}}
{"type":"content_block_stop","index":0}
{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}
{"type":"message_stop"}`,
	responses: `{"type":"response.created","response":{"id":"resp_abc","model":"fixture","object":"response","status":"in_progress","created_at":1,"output":[]}}
{"type":"response.output_item.added","output_index":0,"item":{"id":"msg_abc","type":"message","role":"assistant","content":[],"status":"in_progress"}}
{"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"msg_abc","delta":"LOCAL_OK"}
{"type":"response.output_item.done","output_index":0,"item":{"id":"msg_abc","type":"message","role":"assistant","content":[{"type":"output_text","text":"LOCAL_OK","annotations":[]}],"status":"completed"}}
{"type":"response.completed","response":{"id":"resp_abc","model":"fixture","created_at":1,"object":"response","output":[{"id":"msg_abc","type":"message","role":"assistant","content":[{"type":"output_text","text":"LOCAL_OK","annotations":[]}],"status":"completed"}],"status":"completed","usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}`,
}
