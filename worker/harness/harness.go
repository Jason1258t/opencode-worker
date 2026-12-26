// Package harness runs a single coding-agent turn against a Worker-owned
// loopback relay. The caller owns workspace provisioning and durable state.
package harness

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// APIKey must be a short-lived relay credential, never an upstream key.
// Binary is an optional absolute path to a trusted CLI.
type Config struct {
	ID, BaseURL, Model, Format, APIKey, Dir, Binary string
	Isolate                                         bool // require the system sandbox; fail closed if unavailable
}

const (
	chat      = "openai-chat"
	responses = "openai-responses"
	messages  = "anthropic-messages"
)

var binaries = map[string]string{"opencode": "opencode", "deepseek": "dsh", "claude-code": "claude", "codex": "codex"}
var modelID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._:/@+~-]{0,199}$`)

// Compatible reports native wire support, not installation or model availability.
func Compatible(id, format string) bool {
	switch id {
	case "opencode", "deepseek":
		return format == chat || format == responses || format == messages
	case "claude-code":
		return format == messages
	case "codex":
		return format == responses
	}
	return false
}

func (c Config) validate() error {
	if !Compatible(c.ID, c.Format) {
		return errors.New("incompatible harness and API format")
	}
	if !modelID.MatchString(c.Model) || len(c.APIKey) == 0 || len(c.APIKey) > 4096 || strings.ContainsAny(c.APIKey, "\x00\r\n") {
		return errors.New("invalid model or relay credential")
	}
	u, err := url.Parse(c.BaseURL)
	if err != nil || u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" || u.Port() == "" {
		return errors.New("invalid local relay URL")
	}
	addr, err := netip.ParseAddrPort(u.Host)
	prefix := "/v1"
	if c.Format == messages {
		prefix = ""
	}
	if err != nil || !addr.Addr().IsLoopback() || addr.Port() == 0 || u.Path != prefix {
		return errors.New("expected loopback relay with matching API prefix")
	}
	if c.Binary != "" && !filepath.IsAbs(c.Binary) {
		return errors.New("binary override must be absolute")
	}
	info, err := os.Stat(c.Dir)
	if err != nil || !info.IsDir() {
		return errors.New("workspace directory required")
	}
	return nil
}

func writeJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}

func (c Config) prepare(home string) (*exec.Cmd, error) {
	bin := c.Binary
	if bin == "" {
		bin = binaries[c.ID]
	}
	// PATH comes from the operator, not the workspace or a model response.
	var paths []string
	for _, p := range filepath.SplitList(os.Getenv("PATH")) {
		if filepath.IsAbs(p) {
			paths = append(paths, p)
		}
	}
	tmp := home
	if c.Isolate && c.ID == "codex" {
		// Codex refuses to install its helpers when CODEX_HOME is under TMPDIR.
		tmp = filepath.Join(home, "tmp")
		if err := os.Mkdir(tmp, 0700); err != nil {
			return nil, err
		}
	}
	env := []string{"PATH=" + strings.Join(paths, string(os.PathListSeparator)), "HOME=" + home, "TMPDIR=" + tmp, "TERM=dumb", "NO_COLOR=1",
		"XDG_CACHE_HOME=" + home + "/cache", "XDG_CONFIG_HOME=" + home + "/config", "XDG_DATA_HOME=" + home + "/data", "XDG_STATE_HOME=" + home + "/state"}
	key := "FS_HARNESS_KEY=" + c.APIKey
	var args []string
	switch c.ID {
	case "opencode":
		provider := map[string]string{chat: "openai-compatible", responses: "openai-compatible/responses", messages: "anthropic-compatible"}[c.Format]
		endpoint := c.BaseURL
		if c.Format == messages {
			endpoint += "/v1"
		}
		config := map[string]any{
			"agents": map[string]any{"title": map[string]bool{"disabled": true}},
			"providers": map[string]any{"forge": map[string]any{
				"name": "Forge Spirits", "env": []string{"FS_HARNESS_KEY"}, "package": "@opencode/ai/providers/" + provider,
				"settings": map[string]string{"baseURL": endpoint},
				"models":   map[string]any{c.Model: map[string]string{"name": c.Model}},
			}},
		}
		data, err := json.Marshal(config)
		if err != nil {
			return nil, err
		}
		env = append(env, key, "OPENCODE_CONFIG_CONTENT="+string(data), "OPENCODE_DISABLE_MODELS_FETCH=true", "OPENCODE_DISABLE_PROJECT_CONFIG=true", "OPENCODE_DISABLE_AUTOUPDATE=true")
		args = []string{"run", "--standalone", "--format", "json", "--title", "Forge Spirits", "--model", "forge/" + c.Model}
	case "deepseek":
		api := c.Format
		if api == chat {
			api = "openai-completions"
		}
		// JSON is a valid Cordis YAML patch and does not interpolate identifiers.
		path := filepath.Join(home, "route.yml")
		patch := []map[string]any{
			{"id": "session-title-llm", "disabled": true},
			{"id": "llm-pi-ai", "config": map[string]any{"providers": map[string]any{"forge": map[string]any{
				"apiKeyEnv": "FS_HARNESS_KEY", "api": api, "baseURL": c.BaseURL,
				"models":      []map[string]any{{"id": c.Model, "name": c.Model}},
				"retryPolicy": map[string]any{"mode": "normal", "maxRetries": 0},
			}}}},
			{"id": "agent-default-model", "config": map[string]string{"provider": "forge", "model": c.Model}},
		}
		if err := writeJSON(path, patch); err != nil {
			return nil, err
		}
		env = append(env, key, "DSH_HOME="+home+"/dsh", "DSH_TELEMETRY_MODE=DISABLED")
		args = []string{"--profile", "headless", "--patch", path, "--json", "--permission-mode", "workspace-write", "-"}
	case "claude-code":
		env = append(env, "ANTHROPIC_API_KEY="+c.APIKey, "ANTHROPIC_BASE_URL="+c.BaseURL, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "CLAUDE_CONFIG_DIR="+home+"/claude", "CLAUDE_CODE_MAX_RETRIES=0")
		args = []string{"-p", "--bare", "--model", c.Model, "--setting-sources", "user", "--permission-mode", "dontAsk", "--strict-mcp-config", "--no-session-persistence", "--output-format", "stream-json", "--verbose"}
	case "codex":
		config := `model_provider="forge"
[shell_environment_policy]
inherit="none"
[model_providers.forge]
name="Forge Spirits"
base_url=` + strconv.Quote(c.BaseURL) + `
env_key="FS_HARNESS_KEY"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`
		if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
			return nil, err
		}
		env = append(env, key, "CODEX_HOME="+home)
		args = []string{"exec", "--model", c.Model, "--json", "--ephemeral", "--skip-git-repo-check", "--sandbox", "workspace-write", "-"}
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = c.Dir
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 2 * time.Second
	return cmd, nil
}

// Run sends the prompt via stdin and forwards the native JSON event stream.
// A failure may follow a tool effect. No implicit restart or provider fallback.
func Run(ctx context.Context, c Config, prompt string, stdout, stderr io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.BaseURL = strings.TrimRight(c.BaseURL, "/")
	if err := c.validate(); err != nil {
		return err
	}
	if strings.TrimSpace(prompt) == "" {
		return errors.New("empty task")
	}
	home, err := os.MkdirTemp("", "forge-harness-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(home)
	if c.Isolate {
		home, err = filepath.EvalSymlinks(home)
		if err != nil {
			return err
		}
	}
	cmd, err := c.prepare(home)
	if err != nil {
		return err
	}
	if c.Isolate {
		base := c.BaseURL
		if c.ID == "opencode" {
			server, stop, err := openCodeServer(ctx, cmd, c.BaseURL, home)
			if err != nil {
				return err
			}
			defer stop()
			base = server
			cmd.Args = append([]string{cmd.Args[0], "run", "--server", server}, cmd.Args[3:]...)
			clientEnv := []string{}
			for _, e := range cmd.Env {
				if !strings.HasPrefix(e, "FS_HARNESS_KEY=") {
					clientEnv = append(clientEnv, e)
				}
			}
			cmd.Env = clientEnv
		}
		if err := isolate(cmd, base, home, "", c.ID); err != nil {
			return err
		}
	}
	cmd.Stdin = strings.NewReader(prompt)
	if stdout == nil {
		stdout = io.Discard
	}
	if stderr == nil || c.ID == "deepseek" {
		stderr = io.Discard
	} // dsh may print reasoning on stderr.
	// Both streams may share the same destination.
	var mu sync.Mutex
	out := &filter{dst: stdout, mu: &mu, key: []byte(c.APIKey)}
	diag := &filter{dst: stderr, mu: &mu, key: []byte(c.APIKey)}
	cmd.Stdout, cmd.Stderr = out, diag
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("%s start: %w", c.ID, err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err = <-done:
	case <-ctx.Done():
		// The harness and ordinary child tools share a process group.
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
		err = ctx.Err()
	}
	return errors.Join(err, out.flush(), diag.flush())
}

// Keep only a suffix that might start a credential split across writes.
type filter struct {
	dst       io.Writer
	mu        *sync.Mutex
	key, tail []byte
}

func (f *filter) Write(p []byte) (int, error) {
	b := append(f.tail, p...)
	f.tail = nil
	// Consume complete matches first. A repeated key may end in its own prefix.
	for {
		before, after, found := bytes.Cut(b, f.key)
		if !found {
			break
		}
		if err := f.emit(before); err != nil {
			return 0, err
		}
		if err := f.emit([]byte("[REDACTED]")); err != nil {
			return 0, err
		}
		b = after
	}
	cut := len(b)
	for i := min(len(f.key)-1, len(b)); i > 0; i-- {
		if bytes.Equal(b[len(b)-i:], f.key[:i]) {
			cut -= i
			break
		}
	}
	f.tail = bytes.Clone(b[cut:])
	err := f.emit(b[:cut])
	if err != nil {
		return 0, err
	}
	return len(p), nil
}
func (f *filter) flush() error { return f.emit(f.tail) }
func (f *filter) emit(p []byte) error {
	if len(p) == 0 {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	n, err := f.dst.Write(p)
	if err == nil && n != len(p) {
		err = io.ErrShortWrite
	}
	return err
}
