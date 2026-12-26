package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"forge.local/analytics"
	"forge.local/gateway"
)

func TestAnalyticsDrain(t *testing.T) {
	dir := t.TempDir()
	summary := filepath.Join(dir, "snapshot.json")
	stats := startAnalytics(filepath.Join(dir, "stats.db"), summary, "demo", "opencode", "primary")
	stats.enqueue(gateway.Observation{RequestID: "r1", CallID: "a", Model: "primary", Outcome: "error"})
	stats.enqueue(gateway.Observation{RequestID: "r1", CallID: "b", Model: "secondary", Outcome: "success"})
	stats.finish()
	data, err := os.ReadFile(summary)
	if err != nil {
		t.Fatal(err)
	}
	var out analytics.Summary
	if json.Unmarshal(data, &out) != nil || len(out.Items) != 2 {
		t.Fatal(string(data))
	}
	a, b := out.Items[0], out.Items[1]
	if a.Requests != 1 || a.Calls != 1 || a.Errors != 1 || b.Requests != 0 || b.Calls != 1 || b.OutputTokens != nil {
		t.Fatal(out)
	}
}

func TestBlockedAnalytics(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &observations{queue: make(chan gateway.Observation, 1), done: make(chan struct{})}
		start := time.Now()
		s.enqueue(gateway.Observation{})
		s.enqueue(gateway.Observation{})
		if time.Since(start) != 0 {
			t.Fatal("relay blocked")
		}
		s.finish()
		if time.Since(start) != 2*time.Second {
			t.Fatal("drain exceeded deadline")
		}
		s.enqueue(gateway.Observation{})
	})
}
