package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/archive"
	"github.com/nats-io/nats.go"
)

func TestStrictBrokerAndFlagHandling(t *testing.T) {
	vals := map[string]string{"FS_ORDER_ARCHIVE_DSN": "dsn", "TOKEN": "credential"}
	lookup := func(name string) string { return vals[name] }
	conf := func(url string, extra ...string) (config, error) {
		vals["FS_NATS_URL"] = url
		return parse(append([]string{"-project", "test"}, extra...), io.Discard, lookup)
	}
	const local = "nats://127.0.0.1:4222"
	c, e := conf(local)
	if e != nil || c.url != local || c.ttl != 48*time.Hour || c.interval != 5*time.Minute {
		t.Fatal("unexpected defaults")
	}
	if _, e = conf("nats://[::1]:4222"); e != nil {
		t.Fatal(e)
	}
	if _, e = conf("tls://broker.invalid:4222", "-nats-token-env", "TOKEN", "-once"); e != nil {
		t.Fatal(e)
	}
	for _, url := range []string{"", "nats://127.0.0.1", "nats://127.0.0.1:0", "nats://127.0.0.1:65536", "nats://localhost:4222", "nats://external.invalid:4222", "nats://127.0.0.1:4222,nats://external.invalid:4222", "nats://a@127.0.0.1:4222", "tls://u:p@broker.invalid:4222", local + "?token=credential", local + "#x", local + "/abc", "ws://127.0.0.1:4222"} {
		if _, e = conf(url, "-nats-token-env", "TOKEN"); e == nil {
			t.Fatal("accepted unsafe URL")
		}
	}
	if _, e = conf("tls://broker.invalid:4222"); e == nil {
		t.Fatal("remote authorization missing")
	}
	for _, extra := range [][]string{{"-project", "a.b"}, {"-ttl", "-1h"}, {"-ttl", "8761h"}, {"-prune-interval", "0"}, {"-dsn-env", "missing"}, {"-dsn-env", "postgres://user:credential@host"}, {"-nats-token-env", "missing"}, {"-nats-token-env", ""}, {"-nats-token-env", "FS_ORDER_ARCHIVE_DSN"}} {
		if _, e = conf(local, extra...); e == nil {
			t.Fatal("accepted invalid option")
		}
	}
}

func TestNoDiagnosticLeaks(t *testing.T) {
	const secret = "fixture-never-log"
	t.Setenv("FS_ORDER_ARCHIVE_DSN", "postgres://user:"+secret+"@%zz")
	t.Setenv("FS_NATS_URL", "nats://127.0.0.1:4222")
	for _, args := range [][]string{{"-ttl", secret}, {"-dsn-env", "postgres://" + secret}, {"--" + secret}, {"-project", "test"}} {
		var out bytes.Buffer
		rc := cli(t.Context(), args, &out, &out)
		if rc == 0 || strings.Contains(out.String(), secret) {
			t.Fatal("unsafe diagnostic")
		}
	}
}

func TestIdlePrunesAndStops(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithTimeout(t.Context(), 125*time.Second)
		defer stop()
		prunes, closed := 0, 0
		err := run(ctx, config{project: "site", interval: time.Minute}, func(context.Context, config) (*session, error) {
			return &session{
				prune: func(_ context.Context, project string) (int64, error) {
					if project != "site" {
						t.Fatal("cross-project prune")
					}
					prunes++
					return 0, nil
				},
				next: func(poll context.Context, apply func(context.Context, exchange.Event) error) error {
					<-poll.Done()
					return poll.Err()
				},
				close: func() { closed++ },
			}, nil
		})
		if !errors.Is(err, context.DeadlineExceeded) || prunes != 3 || closed != 1 {
			t.Fatal(err, prunes, closed)
		}
	})
}

func TestOnceIdempotentRetryAndAck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		event := exchange.Event{Project: "p", Revision: 37}
		for _, scenario := range []string{"ok", "lost-ack", "lost-db", "empty", "wrong-project"} {
			opens, pulls, writes, acks, closed := 0, 0, 0, 0, 0
			err := run(t.Context(), config{project: "p", once: true, interval: time.Hour}, func(context.Context, config) (*session, error) {
				opens++
				if opens == 1 {
					return nil, nats.ErrNoServers
				}
				return &session{
					prune: func(context.Context, string) (int64, error) { return 0, nil },
					next: func(poll context.Context, apply func(context.Context, exchange.Event) error) error {
						pulls++
						if scenario == "empty" {
							return context.DeadlineExceeded
						}
						if scenario == "wrong-project" {
							return apply(poll, exchange.Event{Project: "q"})
						}
						if e := apply(poll, event); e != nil {
							return e
						}
						acks++
						if scenario == "lost-ack" {
							return context.DeadlineExceeded
						}
						return nil
					},
					apply: func(ctx context.Context, e exchange.Event) error {
						writes++
						if e != event {
							t.Fatal("changed retry payload")
						}
						if scenario == "lost-db" || writes == 1 {
							return archive.ErrUnavailable
						}
						return nil
					},
					close: func() { closed++ },
				}, nil
			})
			if pulls != 1 || opens != 2 || closed != 1 {
				t.Fatal("pulled again after delivery")
			}
			switch scenario {
			case "ok":
				if err != nil || acks != 1 || writes != 2 {
					t.Fatal(err, acks, writes)
				}
			case "lost-ack":
				if !errors.Is(err, errPending) || acks != 1 {
					t.Fatal("false ack")
				}
			case "lost-db":
				if !errors.Is(err, errPending) || acks != 0 || writes != 2 {
					t.Fatal("failed commit acknowledged")
				}
			case "empty":
				if !errors.Is(err, errIdle) || writes != 0 {
					t.Fatal("false success on timeout")
				}
			case "wrong-project":
				if err == nil || writes != 0 {
					t.Fatal("cross-project write")
				}
			}
		}
	})
}

func TestReconnectBudget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for e, want := range map[error]int{nats.ErrDisconnected: 4, nats.ErrAuthorization: 1, archive.ErrConflict: 1} {
			attempts := 0
			got := run(t.Context(), config{}, func(context.Context, config) (*session, error) { attempts++; return nil, e })
			if !errors.Is(got, e) || attempts != want {
				t.Fatal(got, attempts)
			}
		}
	})
}
