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
