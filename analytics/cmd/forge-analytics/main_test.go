package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"forge.local/analytics"
)

func TestCLI(t *testing.T) {
	var out bytes.Buffer
	root := t.TempDir()
	db := filepath.Join(root, "audit.db")
	command := func(input string, args ...string) error {
		out.Reset()
		return run(t.Context(), append([]string{"-db", db}, args...), strings.NewReader(input), &out)
	}
	req := `{"id":"req-1","kind":"request","origin":"demo","requestId":"req-1","harness":"cli","model":"fixture"}`
	if err := command(req+"\n"+req, "record"); err != nil {
		t.Fatal(err)
	}
	if err := command(`{"prompt":"hidden"}`, "record"); err == nil || strings.Contains(err.Error(), "hidden") {
		t.Fatal("unexpected raw field")
	}
	if err := command("", "pending"); err != nil || out.String() != "{\"pending\":1}\n" {
		t.Fatal(out.String(), err)
	}
	if err := command("", "-output", db, "export"); err == nil {
		t.Fatal("export overwrote database")
	}
	dest := filepath.Join(root, "panel.json")
	if err := command("", "-output", dest, "export"); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(dest)
	if err != nil || strings.TrimSpace(string(got)) != `{"items":[{"model":"fixture","harness":"cli","origin":"demo","requests":1,"calls":0,"errors":0,"ttftP95Ms":null,"outputTokens":null,"passed":0,"failed":0}]}` {
		t.Fatal(string(got), err)
	}
}

func TestSchedule(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		n := 0
		err := schedule(t.Context(), time.Second, 3, func(context.Context) error { n++; return nil })
		if err != nil || n != 3 || time.Since(start) != 2*time.Second {
			t.Fatal(n, err)
		}
		fail := errors.New("exhausted")
		err = schedule(t.Context(), time.Second, 0, func(context.Context) error { n++; return fail })
		if err != fail || n != 4 {
			t.Fatal(n, err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		time.AfterFunc(time.Second, cancel)
		err = schedule(ctx, time.Minute, 0, func(context.Context) error { n++; return nil })
		if err != nil || n != 5 || time.Since(start) != 3*time.Second {
			t.Fatal(n, err)
		}
	})
}

func TestQueueCLI(t *testing.T) {
	var out bytes.Buffer
	db := filepath.Join(t.TempDir(), "queue.db")
	command := func(input string, args ...string) error {
		out.Reset()
		return run(t.Context(), append([]string{"-db", db}, args...), strings.NewReader(input), &out)
	}
	if err := command("", "-max-pending", "1", "queue"); err != nil {
		t.Fatal(err)
	}
	req := `{"id":"req-1","kind":"request","origin":"demo","requestId":"req-1","harness":"cli","model":"fixture"}`
	if err := command(req+"\n"+strings.ReplaceAll(req, "req-1", "req-2"), "record"); !errors.Is(err, analytics.ErrFull) {
		t.Fatal(err)
	}
	t.Setenv("FS_ANALYTICS_DSN", "")
	if err := command("", "-interval", "1s", "sync"); err != analytics.ErrDestination {
		t.Fatal(err)
	}
	if err := command("", "queue"); err != nil || !strings.Contains(out.String(), `"pending":1`) || !strings.Contains(out.String(), `"rejected":1`) {
		t.Fatal(out.String(), err)
	}
}

func TestTaskReplay(t *testing.T) {
	var out bytes.Buffer
	db := filepath.Join(t.TempDir(), "evidence.db")
	cmd := func(input string, op string) error {
		out.Reset()
		return run(t.Context(), []string{"-db", db, op}, strings.NewReader(input), &out)
	}
	raw, err := os.ReadFile("../../testdata/tasks.ndjson")
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd(strings.Replace(string(raw), "benchmark", "live", 1), "task-replay"); err == nil {
		t.Fatal("live accepted in replay")
	}
	for _, op := range []string{"task-replay", "task-record"} {
		if err = cmd(string(raw), op); err != nil {
			t.Fatal(err)
		}
	}
	if err = cmd("", "recommend"); err != nil || !strings.Contains(out.String(), `"action":"review_route"`) {
		t.Fatal(out.String(), err)
	}
}
