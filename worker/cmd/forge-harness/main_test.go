package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"forge.local/gateway"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSavedRouteRelay(t *testing.T) {
	if _, err := os.Stat("/usr/bin/curl"); err != nil {
		t.Skip("test CLI requires /usr/bin/curl")
	}
	t.Setenv("FS_EGRESS_FILE", "")
	var calls atomic.Int32
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("x-api-key") != "fake-secret" || r.URL.Path != "/v1/messages" {
			t.Error("wrong request")
		}
		switch calls.Add(1) {
		case 1:
			if !strings.Contains(string(body), "first") {
				t.Error("wrong first model")
			}
			w.Header().Set("Retry-After", "90")
			w.WriteHeader(429)
		case 5:
			w.WriteHeader(http.StatusPartialContent)
		case 2, 3, 4:
			if !strings.Contains(string(body), "second") {
				t.Error("wrong second model")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"type\":\"message_stop\"}\n\n")
		default:
			t.Error("profile budget exceeded")
		}
	}))
	defer mock.Close()
	root := t.TempDir()
	path := filepath.Join(root, "routes.db")
	file := filepath.Join(root, "secret")
	if err := os.WriteFile(file, []byte("fake-secret\n"), 0400); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_ROUTE_FIXTURE_FILE", file)
	t.Setenv("FS_ROUTE_FIXTURE_BASE_URL", mock.URL)
	lib, e := gateway.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	for _, id := range []string{"first", "second"} {
		_, e = lib.Change(t.Context(), "cli", id, id, gateway.Fields{Name: id, Format: gateway.Messages, Model: id, BaseURL: mock.URL, KeyRef: "env:FS_ROUTE_FIXTURE", Enabled: true}, false)
		if e != nil {
			t.Fatal(e)
		}
	}
	_, e = lib.ChangeRoute(t.Context(), "cli", "profile", gateway.Route{ID: "writer", Harness: "claude-code", Connections: []string{"first", "second"}, FallbackOnLimit: true, MaxCalls: 2, TimeoutSeconds: 30}, false)
	if e != nil {
		t.Fatal(e)
	}
	lib.Close()
	bin := filepath.Join(root, "cli")
	script := `#!/bin/sh
set -eu
test -z "${FS_ROUTE_FIXTURE_FILE-}"
test "$ANTHROPIC_API_KEY" != fake-secret
test "$3" = --model
model=$4
call() {
 /usr/bin/curl -q -sS --max-time 3 -o /dev/null -w '%{http_code}' -H "x-api-key: $ANTHROPIC_API_KEY" --data "{\"model\":\"$model\"}" "$ANTHROPIC_BASE_URL/v1/messages"
}
test "$(call)" = 200
if [ -e try-extra ]; then
 call || true
 exec /bin/sleep 15
fi
`
	if e = os.WriteFile(bin, []byte(script), 0700); e != nil {
		t.Fatal(e)
	}
	stdin, oldFlags := os.Stdin, flag.CommandLine
	original := os.Args
	defer func() { os.Stdin = stdin; flag.CommandLine = oldFlags; os.Args = original }()
	project := t.TempDir()
	args := []string{"forge-harness", "-db", path, "-route", "writer", "-dir", project, "-binary", bin}
	for _, flags := range [][]string{{"-harness", "claude-code"}, {"-fallback-on-limit=false"}, {"-max-calls", "3"}, {"-timeout", "31s"}} {
		flag.CommandLine = flag.NewFlagSet("cli", flag.ContinueOnError)
		os.Args = append(args, flags...)
		if run() == nil {
			t.Fatal("accepted overriding profile", flags)
		}
	}
	invoke := func(argv []string, prompt bool) error {
		t.Helper()
		r, w, e := os.Pipe()
		if e != nil {
			t.Fatal(e)
		}
		defer r.Close()
		defer w.Close()
		if prompt {
			fmt.Fprintln(w, "test")
			w.Close()
		}
		os.Stdin = r
		os.Args = argv
		flag.CommandLine = flag.NewFlagSet("cli", flag.ContinueOnError)
		return run()
	}
	if e = invoke(append(args, "-timeout", "30ms"), false); !errors.Is(e, context.DeadlineExceeded) || calls.Load() != 0 {
		t.Fatal(e, calls.Load())
	}
	// Even an unreadable analytics database must not disable the route,
	// erase its quota observation, or give the relay another call.
	broken := filepath.Join(root, "unavailable.db")
	if err := os.Mkdir(broken, 0700); err != nil {
		t.Fatal(err)
	}
	summary := filepath.Join(root, "panel.json")
	if e = os.WriteFile(filepath.Join(project, "try-extra"), nil, 0600); e != nil {
		t.Fatal(e)
	}
	started := time.Now()
	if e = invoke(append(args, "-analytics", broken, "-summary", summary), true); e == nil ||
		!strings.Contains(e.Error(), "gateway call budget exhausted (calls=2/2)") ||
		!strings.Contains(e.Error(), "verify tool effects") || strings.Contains(e.Error(), "fake-secret") ||
		calls.Load() != 2 || time.Since(started) > 8*time.Second {
		t.Fatal(e, calls.Load())
	}
	if e = os.Remove(filepath.Join(project, "try-extra")); e != nil {
		t.Fatal(e)
	}
	if _, err := os.Stat(summary); !os.IsNotExist(err) {
		t.Fatal("published summary from unavailable analytics")
	}
	// A new process opens the same DB without analytics. The emitted CLI
	// model must now be second, including when fallback is disabled.
	if e = invoke(append(args, "-max-calls", "1"), true); e != nil || calls.Load() != 3 {
		t.Fatal(e, calls.Load())
	}
	adhoc := []string{"forge-harness", "-db", path, "-harness", "claude-code", "-connection", "first,second", "-fallback-on-limit", "-max-calls", "2", "-binary", bin, "-dir", t.TempDir()}
	if e = invoke(append(adhoc, "-max-calls", "1", "-fallback-on-limit=false"), true); e != nil || calls.Load() != 4 {
		t.Fatal(e, calls.Load())
	}
	lib, e = gateway.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	defer lib.Close()
	rows, e := lib.ModelMatrix(t.Context())
	if e != nil || len(rows) != 2 || len(rows[0].Inference) != 1 || len(rows[1].Inference) != 1 {
		t.Fatal(rows, e)
	}
	a, b := rows[0].Inference[0], rows[1].Inference[0]
	if a.Harness != "claude-code" || a.Status != "error" || a.RetryAfter == nil || a.RetryAfter.Sub(a.ObservedAt) != 90*time.Second ||
		b.Harness != "claude-code" || b.Status != "success" || b.RetryAfter != nil {
		t.Fatal(a, b)
	}
	// A new connection revision clears the observation, preserving explicit
	// ad-hoc fallback and the old physical call budget.
	first, e := lib.Get(t.Context(), "first")
	if e != nil {
		t.Fatal(e)
	}
	first.Name = "renamed"
	if _, e = lib.Change(t.Context(), "cli", "rename", first.ID, first.Fields, false); e != nil {
		t.Fatal(e)
	}
	calls.Store(0)
	if e = invoke(adhoc, true); e != nil || calls.Load() != 2 {
		t.Fatal(e, calls.Load())
	}
	// A client that retries indefinitely after an incomplete response must
	// finish promptly, without another upstream request.
	calls.Store(4)
	retrying := strings.Split(script, "test \"$(call)")[0] + "call || true\nexec /bin/sleep 15\n"
	if err := os.WriteFile(bin, []byte(retrying), 0700); err != nil {
		t.Fatal(err)
	}
	started = time.Now()
	if e = invoke(args, true); e == nil || calls.Load() != 5 || time.Since(started) > 8*time.Second {
		t.Fatal(e, calls.Load(), time.Since(started))
	}
}
