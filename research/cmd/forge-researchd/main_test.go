package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/brokertest"
	"forge.local/research"
	"forge.local/worker/office"
	"forge.local/worker/strictjson"
	"github.com/nats-io/nats.go/jetstream"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type delivery struct{}

func (delivery) Run(context.Context, exchange.Order) (string, error) { return "delivery-proof", nil }
func (delivery) Lookup(context.Context, exchange.Order) (string, error) {
	return "", exchange.ErrUncertain
}

func TestDaemonSharedProject(t *testing.T) {
	nc, _ := brokertest.Start(t)
	root := t.TempDir()
	binary := filepath.Join(root, "forge-researchd")
	build := exec.CommandContext(t.Context(), "go", "build", "-mod=readonly", "-o", binary, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	// Provision the identical route used by forge-dispatch first.
	bus, err := exchange.Open(ctx, nc, "site", "delivery")
	check(t, err)
	msg := exchange.Order{ID: "ship-one", To: "delivery", Kind: "publish", Input: "artifact", Deadline: time.Now().UTC().Add(time.Hour)}
	check(t, bus.Send(ctx, msg))
	var cfg struct {
		UID int `json:"uid"`
		research.Plan
	}
	check(t, strictjson.Read("../../plan.example.json", &cfg))
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/search" || r.FormValue("q") != cfg.Bindings[0].Query || strings.Contains(fmt.Sprint(r.Form), "private_marker") {
			t.Error("unexpected request")
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"results":[{"title":"Build","url":"https://go.dev/doc/build","content":"Build with a module.","engine":"docs"}]}`)
	}))
	defer server.Close()
	cfg.UID, cfg.Endpoint = os.Geteuid(), server.URL
	dir, plan, roster := filepath.Join(root, "state"), filepath.Join(root, "plan"), filepath.Join(root, "roster")
	body, err := json.Marshal(cfg)
	check(t, err)
	check(t, os.WriteFile(plan, body, 0600))
	body, err = os.ReadFile("../../../worker/office/example.json")
	check(t, err)
	check(t, os.WriteFile(roster, body, 0600))
	var members office.Config
	check(t, strictjson.Read(roster, &members))
	store, err := office.Open(dir, members)
	check(t, err)
	defer store.Close()

	start := func() func() {
		t.Helper()
		cmd := exec.CommandContext(ctx, binary, "-dir", dir, "-plan", plan, "-roster", roster, "-project", "site")
		cmd.Dir = root
		cmd.Env = []string{"HOME=" + root, "GOMAXPROCS=2", "FS_NATS_URL=" + nc.ConnectedUrl(), "FS_NATS_TOKEN=" + nc.Opts.Token}
		var diagnostics bytes.Buffer
		cmd.Stderr = &diagnostics
		check(t, cmd.Start())
		stopped := false
		stop := func() {
			t.Helper()
			if stopped {
				return
			}
			stopped = true
			_ = cmd.Process.Signal(os.Interrupt)
			if err := cmd.Wait(); err != nil || !strings.Contains(diagnostics.String(), "forge-researchd: connected") ||
				strings.Contains(diagnostics.String(), "private_marker") || strings.Contains(diagnostics.String(), nc.Opts.Token) {
				t.Errorf("daemon did not stop cleanly or leaked private data: %v", err)
			}
		}
		t.Cleanup(stop)
		return stop
	}
	stop := start()
	for _, tc := range []struct{ name, sender, actor, subject string }{
		{"wrong-sender", "bob", "scout", "go-build"},
		{"unknown-topic", "alice", "scout", "unlisted"},
		{"peer", "alice", "bob", "go-build"},
		{"ship-one", "alice", "scout", "go-build"},
	} {
		_, err := store.Do(ctx, tc.sender, office.Request{Action: "issue", Key: "ask-" + tc.name, ID: tc.name, Project: "site", Kind: "research", Target: tc.actor,
			Subject: tc.subject, Expected: "private_marker", Deadline: msg.Deadline})
		check(t, err)
	}
	await := func(name string) {
		t.Helper()
		for {
			result, err := store.Do(ctx, "alice", office.Request{Action: "show", ID: name, Project: "site"})
			check(t, err)
			if o := result.Order; o.State == "submitted" {
				rec, err := bus.Lookup(ctx, "research-"+name)
				check(t, err)
				if rec.State != "done" || len(o.History) != 4 || rec.Proof != o.History[3].Evidence ||
					rec.Proof != fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(o.History[3].Text))) ||
					!strings.Contains(o.History[3].Text, "https://go.dev/doc/build") {
					t.Fatal("invalid receipt or submission")
				}
				return
			}
			select {
			case <-ctx.Done():
				t.Fatal("daemon did not submit")
			case <-time.After(60 * time.Millisecond):
			}
		}
	}
	await("ship-one")
	stop()
	for _, name := range []string{"wrong-sender", "unknown-topic", "peer"} {
		if _, err := bus.Lookup(ctx, "research-"+name); !errors.Is(err, jetstream.ErrKeyNotFound) {
			t.Fatal("unexpected marker", name, err)
		}
	}
	check(t, bus.Take(ctx, "delivery", delivery{}))
	rec, err := bus.Lookup(ctx, msg.ID)
	check(t, err)
	if rec.Proof != "delivery-proof" || !rec.Matches(msg) || calls.Load() != 1 {
		t.Fatal(rec, calls.Load())
	}
	stop = start()
	_, err = store.Do(ctx, "alice", office.Request{Action: "issue", Key: "ask-again", ID: "two", Project: "site", Kind: "research",
		Target: "scout", Subject: "go-build", Expected: "private_marker", Deadline: msg.Deadline})
	check(t, err)
	await("two")
	stop()
	if calls.Load() != 2 {
		t.Fatal("restart repeated search", calls.Load())
	}
}
