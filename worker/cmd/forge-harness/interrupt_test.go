package main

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
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/analytics"
	"forge.local/gateway"
)

// Exercise a real isolated OpenCode process with a disposable project and
// local SSE fixture. Only the test server can see the synthetic credential.
func TestLocalCLIInterruptAfterTool(t *testing.T) {
	bin := os.Getenv("FORGE_TEST_HARNESS_BIN")
	if os.Getenv("FORGE_TEST_HARNESSES") != "1" || bin == "" {
		t.Skip("opt in with an absolute FORGE_TEST_HARNESS_BIN")
	}
	if !filepath.IsAbs(bin) {
		t.Fatal("expected absolute binary path")
	}
	t.Run("unfinished", func(t *testing.T) {
		interruptAfterTool(t, bin, "data: [DONE]\n", "unknown")
	})
	t.Run("provider-error", func(t *testing.T) {
		interruptAfterTool(t, bin, "data: {\"error\":{\"message\":\"halt\"}}\n\n", "error")
	})
}

func interruptAfterTool(t *testing.T, bin, ending, outcome string) {
	const key = "local-synthetic-credential"
	root, project := t.TempDir(), t.TempDir()
	path := filepath.Join(project, "answer.txt")
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		var body struct {
			Model    string
			Stream   bool
			Messages []struct {
				Role string
				ID   string `json:"tool_call_id"`
			}
		}
		if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer "+key ||
			json.NewDecoder(r.Body).Decode(&body) != nil || !body.Stream {
			t.Error("unexpected request")
			w.WriteHeader(400)
			return
		}
		if n == 1 && body.Model == "limited" {
			w.WriteHeader(429)
			return
		}
		if body.Model != "fixture" || n > 3 {
			t.Errorf("unexpected call %d to %q", n, body.Model)
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(delta, reason string) {
			fmt.Fprintf(w, "data: "+`{"id":"chatcmpl-demo%d","object":"chat.completion.chunk","created":1,"model":"fixture","choices":[{"index":0,"delta":%s,"finish_reason":%s}]}`+"\n\n", n, delta, reason)
		}
		if n == 2 {
			send(`{"role":"assistant","content":"Writing"}`, "null")
			send(`{"tool_calls":[{"index":0,"id":"change","type":"function","function":{"name":"write","arguments":"{\"path\":\"answer.txt\",\"content\":\"ACCEPT\\n\"}"}}]}`, "null")
			send(`{}`, `"tool_calls"`)
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		var receipts int
		for _, m := range body.Messages {
			if m.Role == "tool" && m.ID == "change" {
				receipts++
			}
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != "ACCEPT\n" || receipts != 1 {
			t.Errorf("tool result receipts=%d file=%q err=%v", receipts, data, err)
			return
		}
		// A repeated write would destroy this marker.
		if err := os.WriteFile(path, []byte("observed\n"), 0600); err != nil {
			t.Error(err)
			return
		}
		send(`{"role":"assistant","content":"partial"}`, "null")
		fmt.Fprint(w, ending)
	}))
	defer server.Close()
	url := server.URL + "/v1"
	db := filepath.Join(root, "library.db")
	lib, err := gateway.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"limited", "fixture"} {
		_, err = lib.Change(t.Context(), "test", id, id, gateway.Fields{Name: id, BaseURL: url, Model: id, Format: gateway.Chat, Enabled: true, KeyRef: "env:UPSTREAM"}, false)
		if err != nil {
			t.Fatal(err)
		}
	}
	lib.Close()

	summary := filepath.Join(root, "panel.json")
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "-isolate", "-db", db, "-connection", "limited,fixture", "-fallback-on-limit", "-harness", "opencode",
		"-max-calls", "4", "-timeout", "30s", "-origin", "demo", "-dir", project, "-analytics", filepath.Join(root, "stats.db"), "-summary", summary)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + root, "UPSTREAM=" + key, "UPSTREAM_BASE_URL=" + url}
	cmd.Stdin = strings.NewReader("Write answer.txt using the test server.")
	var out, diag bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &diag
	err = cmd.Run()
	if strings.Contains(out.String()+diag.String(), key) {
		t.Fatal("credential in output")
	}
	if err == nil || cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 1 || ctx.Err() != nil || calls.Load() != 3 ||
		!strings.Contains(diag.String(), "outcome="+outcome+" http=200 calls=3/4") ||
		!strings.Contains(diag.String(), "verify tool effects") {
		t.Fatalf("exit=%v calls=%d diag=%q", err, calls.Load(), diag.String()[:min(600, diag.Len())])
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "observed\n" {
		t.Fatalf("tool effect missing or replayed: %q, %v", data, err)
	}
	lib, err = gateway.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer lib.Close()
	matrix, err := lib.ModelMatrix(t.Context())
	if err != nil || len(matrix) != 2 || len(matrix[0].Inference) != 1 || matrix[0].Inference[0].Status != outcome {
		t.Fatalf("unexpected model matrix after restart: %+v err=%v", matrix, err)
	}

	var report analytics.Summary
	data, err := os.ReadFile(summary)
	if err != nil || json.Unmarshal(data, &report) != nil || len(report.Items) != 2 {
		t.Fatal("summary missing", err)
	}
	var errors int64
	if outcome == "error" {
		errors = 1
	}
	for _, item := range report.Items {
		if item.Origin != "demo" || item.OutputTokens != nil ||
			!(item.Model == "limited" && item.Requests == 2 && item.Calls == 1 && item.Errors == 1 ||
				item.Model == "fixture" && item.Requests == 0 && item.Calls == 2 && item.Errors == errors) {
			t.Fatalf("wrong accounting: %+v", item)
		}
	}
}
