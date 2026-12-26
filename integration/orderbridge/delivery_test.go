package orderbridge

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/archive"
	"forge.local/exchange/brokertest"
	"forge.local/taskpg/pgtest"
	"forge.local/worker/delivery"
	"github.com/jackc/pgx/v5"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestDeliveryThenArchive(t *testing.T) {
	if os.Getenv("FS_TEST_INITDB") != "1" || os.Getenv("FS_TEST_NATS_SERVER") == "" {
		t.Skip("requires disposable JetStream and PostgreSQL")
	}
	nc, restart := brokertest.Start(t)
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	bus, err := exchange.Open(ctx, nc, "site", "delivery")
	check(t, err)
	dir := t.TempDir()
	input := filepath.Join(dir, "input")
	data := []byte("only the approved artifact")
	check(t, os.WriteFile(input, data, 0600))
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	deadline := time.Now().UTC().Add(time.Hour)
	source := delivery.AcceptanceOrder{Order: delivery.Order{ID: "review", ProjectID: "site", Owner: "qa", ExpiresAt: deadline, SHA256: hash}}
	stage := t.TempDir()
	p := delivery.Profile{Version: 1, ProjectID: "site", Reviewer: "qa", Publisher: "ops", Steps: []delivery.Step{{Kind: "deploy", Target: stage}}}
	order := delivery.DeliveryOrder{Order: delivery.Order{ID: "ship", ProjectID: "site", Owner: "ops", ExpiresAt: deadline, SHA256: hash}, AcceptanceID: source.ID, Actions: []string{"deploy"}}
	svc := delivery.Service{StateDir: filepath.Join(dir, "journal"), Adapters: delivery.LocalAdapters()}
	_, err = svc.Review(p, source, "qa", input, true, "checked")
	check(t, err)
	dst := Destination{Project: "site", Service: svc, Resolve: func(_ context.Context, id string) (Grant, error) {
		if id != order.ID {
			return Grant{}, delivery.ErrDenied
		}
		return Grant{Profile: p, Order: order, Source: input, Actor: "ops"}, nil
	}}
	msg := exchange.Order{ID: order.ID, To: "delivery", Kind: "publish", Input: hash, Deadline: deadline}
	bad := msg
	bad.Input = "foreign"
	if _, e := dst.Run(ctx, bad); !errors.Is(e, delivery.ErrDenied) {
		t.Fatal(e)
	}
	check(t, bus.Send(ctx, msg))
	nc = restart()
	bus, err = exchange.Open(ctx, nc, "site", "delivery")
	check(t, err)
	check(t, bus.Take(ctx, "delivery", dst))
	deployed, e := os.ReadFile(filepath.Join(stage, "package.bin"))
	check(t, e)
	if string(deployed) != string(data) {
		t.Fatal("wrong delivery")
	}
	check(t, os.Remove(input))
	verified, e := dst.Lookup(ctx, msg)
	check(t, e)
	receipt, e := bus.Lookup(ctx, order.ID)
	check(t, e)
	if receipt.State != "done" || receipt.Proof != verified {
		t.Fatal(receipt)
	}
	t.Log("verified published bytes, original input removed, archive still offline")

	// Only now start the reporting DB and run the actual subscriber binary.
	dsn := pgtest.Cluster(t)
	admin, err := pgx.Connect(ctx, dsn)
	check(t, err)
	defer admin.Close(context.Background())
	schema, err := os.ReadFile("../../exchange/archive/postgres.sql")
	check(t, err)
	_, err = admin.Exec(ctx, string(schema))
	check(t, err)
	_, err = admin.Exec(ctx, "create role collector login;grant forge_archive_runtime to collector;create role panel login;grant forge_archive_reader to panel")
	check(t, err)
	base := strings.TrimSuffix(dsn, " user=admin")
	reader, err := archive.OpenReader(ctx, base+" user=panel")
	check(t, err)
	defer reader.Close()
	binary := filepath.Join(dir, "collector")
	build := exec.CommandContext(ctx, "go", "build", "-mod=readonly", "-o", binary, "./cmd/forge-order-archive")
	build.Dir = "../../exchange"
	if out, e := build.CombinedOutput(); e != nil {
		t.Fatal(e, string(out))
	}
	for i, state := range []string{"pending", "unknown", "done"} {
		cmd := exec.CommandContext(ctx, binary, "-once", "-project", "site", "-nats-token-env", "FS_NATS_TOKEN")
		cmd.Env = []string{"FS_ORDER_ARCHIVE_DSN=" + base + " user=collector", "FS_NATS_URL=" + nc.ConnectedUrl(), "FS_NATS_TOKEN=" + nc.Opts.Token}
		if out, e := cmd.CombinedOutput(); e != nil {
			t.Fatal(e, string(out))
		}
		list, e := reader.List(ctx, "site", 10)
		check(t, e)
		if len(list) != 1 || list[0].ID != "ship" || list[0].State != state || list[0].Revision != uint64(i+1) {
			t.Fatal(list)
		}
	}
	store, err := archive.Open(ctx, base+" user=collector", time.Millisecond)
	check(t, err)
	defer store.Close()
	count, err := store.PruneProject(ctx, "site")
	check(t, err)
	if count != 1 {
		t.Fatal(count)
	}
	again, err := bus.Lookup(ctx, order.ID)
	check(t, err)
	if again != receipt {
		t.Fatal("report retention affected delivery evidence")
	}
	t.Log("subscriber restarted twice, one row updated in place, TTL affected only the report")
}
