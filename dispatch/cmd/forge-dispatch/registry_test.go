package main

import (
	"context"
	"os"
	"testing"

	"forge.local/exchange/brokertest"
	"forge.local/worker/config"
)

func TestEmptyRegistry(t *testing.T) {
	root := projectsDir(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if registry(ctx, config.Config{}, "", "invalid", "") == nil {
		t.Fatal("missing registry")
	}
	if registry(ctx, config.Config{}, root, "invalid", "") == nil {
		t.Fatal("missing broker")
	}
	nc, _ := brokertest.Start(t)
	check(t, registry(ctx, config.Config{}, root, nc.ConnectedUrl(), nc.Opts.Token))
	entries, err := os.ReadDir(root)
	check(t, err)
	if len(entries) != 0 {
		t.Fatal("unexpected project")
	}
}
