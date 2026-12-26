package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

//go:embed runner.py
var runner []byte

func unitTests(ctx context.Context, paths []string) error {
	src, err := os.Open(".")
	if err != nil {
		return err
	}
	defer src.Close()
	base, err := os.MkdirTemp("/tmp", "forge-verify-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(base)
	base, err = filepath.EvalSymlinks(base)
	if err != nil {
		return err
	}
	work := filepath.Join(base, "work")
	if err := new(snapshot).copy(ctx, src, work, 0); err != nil {
		return errors.New("cannot create isolated checkout snapshot")
	}
	entry := filepath.Join(base, "runner.py")
	if err := os.WriteFile(entry, runner, 0600); err != nil {
		return err
	}
	for i, p := range paths {
		if err := ctx.Err(); err != nil {
			return err
		}
		info, err := os.Lstat(filepath.Join(work, p))
		if err != nil || !info.Mode().IsRegular() {
			return fmt.Errorf("input %d: unavailable test file", i+1)
		}
		if err := runTest(ctx, work, entry, p); err != nil {
			return fmt.Errorf("input %d: %w", i+1, err)
		}
	}
	return ctx.Err()
}

// Keep all guest diagnostics private. Only accept the runner's completion
// record and an independently successful process exit, never console text.
type receipt struct {
	remaining string
	invalid   bool
}

func (r *receipt) Write(data []byte) (int, error) {
	if len(data) > len(r.remaining) || r.remaining[:len(data)] != string(data) {
		r.invalid = true
	} else {
		r.remaining = r.remaining[len(data):]
	}
	return len(data), nil
}

func runTest(ctx context.Context, work, entry, p string) error {
	tmp, err := os.MkdirTemp(filepath.Dir(work), "home-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	cmd, err := sandbox(ctx, work, tmp, entry, p)
	if err != nil {
		return err
	}
	for _, f := range cmd.ExtraFiles {
		defer f.Close()
	}
	result := receipt{remaining: rand.Text()}
	cmd.Stdin = strings.NewReader(result.remaining)
	cmd.Stdout = &result
	if err := run(cmd); err != nil {
		return fmt.Errorf("sandbox or unittest failed: %w", err)
	}
	if result.invalid || result.remaining != "" {
		return errors.New("missing successful unittest run")
	}
	return nil
}

func guest(cmd *exec.Cmd, dir, home, bin string) *exec.Cmd {
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + bin, "HOME=" + home, "TMPDIR=" + home, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_TERMINAL_PROMPT=0", "LC_ALL=C"}
	return cmd
}
