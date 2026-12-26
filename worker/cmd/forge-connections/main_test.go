package main

import (
	"flag"
	"os"
	"path/filepath"
	"testing"

	"forge.local/gateway"
)

func TestManageRoutes(t *testing.T) {
	original, flags := os.Args, flag.CommandLine
	defer func() { os.Args = original; flag.CommandLine = flags }()
	path := filepath.Join(t.TempDir(), "routes.db")
	invoke := func(args ...string) error {
		os.Args = append([]string{"forge-connections", "-db", path}, args...)
		flag.CommandLine = flag.NewFlagSet("cli", flag.ContinueOnError)
		return run()
	}
	if err := invoke("-id", "a", "-name", "test", "-model", "writer", "-key-ref", "env:TEST", "-format", gateway.Chat, "-url", "https://example.invalid/v1", "save"); err != nil {
		t.Fatal(err)
	}
	if err := invoke("-id", "operator", "-connections", "a", "-harness", "opencode", "-max-calls", "7", "-timeout", "2m", "route-save"); err != nil {
		t.Fatal(err)
	}
	if err := invoke("routes"); err != nil {
		t.Fatal(err)
	}
	lib, err := gateway.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer lib.Close()
	routes, err := lib.Routes(t.Context())
	if err != nil || len(routes) != 1 || routes[0].MaxCalls != 7 || routes[0].TimeoutSeconds != 120 || routes[0].Revision != 1 {
		t.Fatal(routes, err)
	}
	if err := invoke("-id", "operator", "-revision", "1", "route-delete"); err != nil {
		t.Fatal(err)
	}
	routes, err = lib.Routes(t.Context())
	if err != nil || len(routes) != 0 {
		t.Fatal(routes, err)
	}
}

func TestPreviewWithoutInference(t *testing.T) {
	old, flags, output := os.Args, flag.CommandLine, os.Stdout
	defer func() { os.Args = old; flag.CommandLine = flags; os.Stdout = output }()
	t.Setenv("FS_EGRESS_FILE", "")
	t.Setenv("FS_PREVIEW", "secret-for-test")
	t.Setenv("FS_PREVIEW_BASE_URL", "http://127.0.0.1:1/v1")
	path := filepath.Join(t.TempDir(), "routes.db")
	invoke := func(args ...string) error {
		os.Args = append([]string{"forge-connections", "-db", path}, args...)
		flag.CommandLine = flag.NewFlagSet("cli", flag.ContinueOnError)
		return run()
	}
	for _, id := range []string{"a", "b", "c"} {
		args := []string{"-id", id, "-name", id, "-model", "writer", "-key-ref", "env:FS_PREVIEW", "-format", gateway.Chat, "-url", "http://127.0.0.1:1/v1"}
		if id != "a" {
			args = append(args, "-enabled")
		}
		if err := invoke(append(args, "save")...); err != nil {
			t.Fatal(err)
		}
	}
	if err := invoke("-id", "office", "-harness", "opencode", "-connections", "a,b,c", "-fallback-on-limit", "route-save"); err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(t.TempDir(), "preview")
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = f
	if err := invoke("-id", "office", "route-preview"); err != nil {
		t.Fatal(err)
	}
	os.Stdout = output
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(f.Name())
	if err != nil || string(b) != `{"id":"office","revision":1,"harness":"opencode","selected":"b","fallbackOn429":["c"]}`+"\n" {
		t.Fatal(string(b), err)
	}
	t.Setenv("FS_PREVIEW", "")
	if invoke("-id", "office", "route-preview") == nil {
		t.Fatal("unbound preview")
	}
}
