package harness

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func fixture(t *testing.T, body string) Config {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "fixture")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nset -eu\n"+body), 0700); err != nil {
		t.Fatal(err)
	}
	return Config{ID: "opencode", Model: "provider/test-v1", Format: chat, APIKey: "private-local-token", BaseURL: "http://127.0.0.1:1234/v1", Dir: dir, Binary: bin}
}

func TestProfiles(t *testing.T) {
	t.Setenv("UPSTREAM_TOKEN", "must-not-reach-child")
	t.Setenv("OPENAI_API_KEY", "must-not-reach-child")
	for _, test := range []struct{ id, format string }{
		{"opencode", chat}, {"opencode", responses}, {"opencode", messages}, {"deepseek", chat}, {"deepseek", responses}, {"deepseek", messages}, {"claude-code", messages}, {"codex", responses},
	} {
		t.Run(test.id+"/"+test.format, func(t *testing.T) {
			c := fixture(t, `
test -z "${UPSTREAM_TOKEN-}${OPENAI_API_KEY-}"
test -n "$HOME"
test "$PYTHONDONTWRITEBYTECODE" = 1
test "$(cat)" = "stdin-only"
case "$*" in *stdin-only*|*private-local-token*) exit 7;; esac
case "$*" in
   run*) echo "$OPENCODE_CONFIG_CONTENT" | grep -q provider/test-v1;;
   --profile*) test -f "$HOME/route.yml"; grep -q provider/test-v1 "$HOME/route.yml";;
   -p*) test "$ANTHROPIC_BASE_URL" = "http://127.0.0.1:1234";;
   exec*) grep -q 'wire_api="responses"' "$HOME/config.toml";;
   *) exit 8;;
esac
key="${FS_HARNESS_KEY-${ANTHROPIC_API_KEY-}}"
test "$key" = "private-local-token"
if grep -r "$key" "$HOME"; then exit 9; fi
echo "$HOME"
echo "$key"
echo "$key" >&2
`)
			c.ID, c.Format = test.id, test.format
			if test.format == messages {
				c.BaseURL = strings.TrimSuffix(c.BaseURL, "/v1")
			}
			var out, diag bytes.Buffer
			if err := Run(t.Context(), c, "stdin-only", &out, &diag); err != nil {
				t.Fatal(err)
			}
			home, tail, ok := strings.Cut(out.String(), "\n")
			if !ok || tail != "[REDACTED]\n" || strings.Contains(diag.String(), c.APIKey) {
				t.Fatal("missing or unredacted streams")
			}
			if _, err := os.Stat(home); !os.IsNotExist(err) {
				t.Fatal("profile retained")
			}
		})
	}
}

func TestRejectInvalidInputs(t *testing.T) {
	c := fixture(t, "exit 0")
	for _, mutate := range []func(*Config){
		func(c *Config) { c.BaseURL = "https://example.org/v1" },
		func(c *Config) { c.BaseURL = "http://127.0.0.1:1234/v1?redirect=1" },
		func(c *Config) { c.BaseURL = "http://token@127.0.0.1:1234/v1" },
		func(c *Config) { c.ID = "codex" },
		func(c *Config) { c.ID = "claude-code" },
		func(c *Config) { c.ID = "unknown" },
		func(c *Config) { c.Model = "bad\nname" },
		func(c *Config) { c.Binary = "./local" },
		func(c *Config) { c.APIKey = "" },
	} {
		bad := c
		mutate(&bad)
		if err := Run(t.Context(), bad, "task", nil, nil); err == nil {
			t.Fatal("accepted invalid request")
		}
	}
}

func TestCancellation(t *testing.T) {
	checkCancellation(t, "sleep 30 &\nwait")
}

func checkCancellation(t *testing.T, body string) string {
	t.Helper()
	c := fixture(t, "echo $$ >leader\necho \"$HOME\" >started\n"+body)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- Run(ctx, c, "task", nil, nil) }()
	var home []byte
	for {
		b, err := os.ReadFile(filepath.Join(c.Dir, "started"))
		if err == nil && len(b) > 1 {
			home = b
			break
		}
		if ctx.Err() != nil {
			t.Fatal("no startup")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("process group still holding output")
	}
	if _, err := os.Stat(strings.TrimSpace(string(home))); !os.IsNotExist(err) {
		t.Fatal("profile retained")
	}
	leader, err := os.ReadFile(filepath.Join(c.Dir, "leader"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(leader))
}

func TestSplitSecrets(t *testing.T) {
	for _, key := range []string{"abcdef", "aaabaaa", "abcabc", "x"} {
		src := "before:" + key + key + "after"
		for i := 0; i <= len(src); i++ {
			var out bytes.Buffer
			f := filter{key: []byte(key), dst: &out, mu: new(sync.Mutex)}
			for _, p := range []string{src[:i], src[i:]} {
				if _, err := f.Write([]byte(p)); err != nil {
					t.Fatal(err)
				}
			}
			if err := f.flush(); err != nil || out.String() != "before:[REDACTED][REDACTED]after" {
				t.Fatalf("split at %d: %s", i, out.String())
			}
		}
	}
}
