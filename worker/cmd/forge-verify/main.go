package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"forge.local/worker/cmd/internal/sandboxchildren"
)

const budget = 30 * time.Second

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	err := sandboxchildren.Adopt()
	if err == nil {
		err = errors.Join(verify(ctx, os.Args[1:]), sandboxchildren.Collect())
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "forge-verify:", err)
		os.Exit(1)
	}
}

var sensitive = regexp.MustCompile(`(?i)(^|/)(\.git|\.ssh|\.gnupg|\.aws|\.env(\.[^/]*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|ed25519|ecdsa|dsa)(\.[^/]*)?|credentials(\.[^/]*)?|[^/]*\.(key|pem|p12|pfx))(/|$)`)

func verify(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("forge-verify", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var check string
	flags.Func("check", "profile", func(value string) error {
		if check != "" || value == "" {
			return errors.New("expected exactly one profile")
		}
		check = value
		return nil
	})
	var paths []string
	flags.Func("path", "relative input file", func(p string) error {
		if !fs.ValidPath(p) || p == "." || strings.ContainsAny(p, "\\\x00\r\n") || sensitive.MatchString(p) {
			return errors.New("unsafe path")
		}
		paths = append(paths, p)
		return nil
	})
	if flags.Parse(args) != nil || flags.NArg() != 0 || len(paths) == 0 || (check != "python-syntax" && check != "text" && check != "json" && check != "python-unittest") {
		return errors.New("usage: forge-verify -check text|python-syntax|json|python-unittest -path relfile [-path ...]")
	}
	if check == "python-unittest" {
		for _, p := range paths {
			name := path.Base(p)
			if !strings.HasPrefix(name, "test_") || !strings.HasSuffix(name, ".py") {
				return errors.New("expected test_*.py")
			}
		}
		return unitTests(ctx, paths)
	}
	for i, p := range paths {
		if err := ctx.Err(); err != nil {
			return err
		}
		data, err := readInput(p)
		if err != nil {
			return fmt.Errorf("input %d: require a bounded regular file without links", i+1)
		}
		if check == "text" {
			if !utf8.Valid(data) || len(bytes.TrimSpace(data)) == 0 || bytes.ContainsRune(data, 0) || data[len(data)-1] != '\n' {
				return fmt.Errorf("input %d: require nonempty UTF-8 text with a final newline", i+1)
			}
			for line := range bytes.Lines(data) {
				if bytes.HasPrefix(line, []byte("<<<<<<< ")) || bytes.HasPrefix(line, []byte(">>>>>>> ")) {
					return fmt.Errorf("input %d: merge marker", i+1)
				}
			}
		} else if check == "json" {
			if !validJSON(data) {
				return fmt.Errorf("input %d: invalid JSON or duplicate key", i+1)
			}
		} else {
			// Compile bytes only. No imports from cwd, site hooks or inherited environment.
			cmd := exec.CommandContext(ctx, python, "-I", "-B", "-S", "-c", "import sys; compile(sys.stdin.buffer.read(), '<input>', 'exec')")
			cmd.Dir = "/"
			cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=/nonexistent"}
			cmd.Stdin = bytes.NewReader(data)
			if err := run(cmd); err != nil {
				return fmt.Errorf("input %d: Python syntax check failed: %w", i+1, err)
			}
		}
	}
	return ctx.Err()
}

// Token walks the object before any unmarshalling can collapse repeated keys.
func validJSON(data []byte) bool {
	if !utf8.Valid(data) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var value func(int) bool
	value = func(depth int) bool {
		tok, err := dec.Token()
		if err != nil || depth > 512 {
			return false
		}
		open, container := tok.(json.Delim)
		if !container {
			return true
		}
		keys := map[string]bool{}
		for dec.More() {
			if open == '{' {
				key, err := dec.Token()
				s, ok := key.(string)
				if err != nil || !ok || keys[s] {
					return false
				}
				keys[s] = true
			}
			if !value(depth + 1) {
				return false
			}
		}
		_, err = dec.Token()
		return err == nil
	}
	if !value(0) {
		return false
	}
	_, err := dec.Token()
	return err == io.EOF
}

func run(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 250 * time.Millisecond
	if err := cmd.Start(); err != nil {
		return err
	}
	defer syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	return cmd.Wait()
}
