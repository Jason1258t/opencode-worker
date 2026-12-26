package research

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/brokertest"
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

func writeFile(t *testing.T, name string, value any) {
	t.Helper()
	body, err := json.Marshal(value)
	check(t, err)
	check(t, os.WriteFile(name, body, 0600))
}

func setup(t *testing.T, handler http.HandlerFunc) (Files, config, *office.Store) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	root := t.TempDir()
	f := Files{Dir: filepath.Join(root, "office"), Plan: filepath.Join(root, "plan"), Roster: filepath.Join(root, "roster"), Project: "site"}
	var members office.Config
	check(t, strictjson.Read("../worker/office/example.json", &members))
	writeFile(t, f.Roster, members)
	uid := os.Geteuid()
	c := config{UID: &uid, Plan: testPlan()}
	c.Endpoint = server.URL
	writeFile(t, f.Plan, c)
	s, err := office.Open(f.Dir, members)
	check(t, err)
	t.Cleanup(func() { s.Close() })
	return f, c, s
}

func issue(t *testing.T, s *office.Store, name, sender, target, subject string) office.Order {
	t.Helper()
	r, err := s.Do(t.Context(), sender, office.Request{Action: "issue", Project: "site", ID: name, Key: "ask-" + name,
		Kind: "research", Target: target, Subject: subject, Expected: "private_marker", Deadline: time.Now().Add(time.Hour)})
	check(t, err)
	return *r.Order
}

func show(t *testing.T, s *office.Store, name string) office.Order {
	t.Helper()
	r, err := s.Do(t.Context(), "alice", office.Request{Action: "show", Project: "site", ID: name})
	check(t, err)
	return *r.Order
}

func TestQueueRevocationAndEnvelope(t *testing.T) {
	f, cfg, s := setup(t, func(w http.ResponseWriter, r *http.Request) { t.Error("unauthorized search") })
	o := issue(t, s, "one", "alice", "scout", "cards")
	service, err := f.open()
	check(t, err)
	msg, ok := service.envelope(o)
	if !ok {
		t.Fatal("missing route")
	}
	check(t, service.store.Close())
	ctx := t.Context()
	check(t, f.Ready(ctx, msg))
	if _, err := f.Lookup(ctx, msg); !errors.Is(err, office.ErrConflict) {
		t.Fatal(err)
	}
	for _, change := range []func(*exchange.Order){
		func(m *exchange.Order) { m.ID = "one" },
		func(m *exchange.Order) { m.To = "delivery" },
		func(m *exchange.Order) { m.Kind = "publish" },
		func(m *exchange.Order) { m.Input = "other" },
		func(m *exchange.Order) { m.Deadline = m.Deadline.Add(time.Second) },
	} {
		bad := msg
		change(&bad)
		if _, e := f.Run(ctx, bad); !errors.Is(e, office.ErrDenied) {
			t.Fatal(e)
		}
	}
	cfg.Bindings[0].Query = "Changed query"
	writeFile(t, f.Plan, cfg)
	if _, err := f.Run(ctx, msg); !errors.Is(err, office.ErrDenied) {
		t.Fatal(err)
	}
	cfg.Bindings[0].Query = testPlan().Bindings[0].Query
	writeFile(t, f.Plan, cfg)
	_, members, err := f.Load()
	check(t, err)
	members.Projects["site"]["alice"] = office.Member{Department: "new", Role: "staff"}
	writeFile(t, f.Roster, members)
	if err := f.Ready(ctx, msg); !errors.Is(err, office.ErrDenied) {
		t.Fatal(err)
	}
	if show(t, s, "one").State != "issued" {
		t.Fatal("unexpected reservation")
	}
}

type lostReply struct {
	Files
	msg exchange.Order
}

func (d *lostReply) Run(ctx context.Context, msg exchange.Order) (string, error) {
	d.msg = msg
	if _, err := d.Files.Run(ctx, msg); err != nil {
		return "", err
	}
	return "", context.DeadlineExceeded
}

type reconcileOnly struct {
	Files
	lookups int
}

func (d *reconcileOnly) Run(context.Context, exchange.Order) (string, error) {
	panic("redelivery attempted execution")
}

func (d *reconcileOnly) Lookup(ctx context.Context, msg exchange.Order) (string, error) {
	d.lookups++
	return d.Files.Lookup(ctx, msg)
}

func TestJetStreamLostReplyAndUnconfirmedSearch(t *testing.T) {
	for _, failure := range []bool{false, true} {
		t.Run(fmt.Sprintf("provider_failure_%t", failure), func(t *testing.T) {
			nc, restart := brokertest.Start(t)
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			var calls atomic.Int32
			f, _, s := setup(t, func(w http.ResponseWriter, r *http.Request) {
				if calls.Add(1) != 1 || r.FormValue("q") != testPlan().Bindings[0].Query {
					t.Error("unexpected search")
				}
				if failure {
					http.Error(w, "unavailable", http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"results":[{"title":"Card","url":"https://docs.example.org/card","content":"Model report","engine":"docs"}]}`)
			})
			issue(t, s, "one", "alice", "scout", "cards")
			bus, err := exchange.Open(ctx, nc, "site", Department)
			check(t, err)
			check(t, f.Poll(ctx, bus))
			check(t, f.Poll(ctx, bus))
			first := &lostReply{Files: f}
			err = bus.Take(ctx, Department, first)
			if !errors.Is(err, exchange.ErrUncertain) || errors.Is(err, ErrSearch) != failure || calls.Load() != 1 {
				t.Fatal(err, calls.Load())
			}
			if show(t, s, "one").State != "unknown" {
				t.Fatal("unconfirmed submission")
			}
			nc = restart()
			bus, err = exchange.Open(ctx, nc, "site", Department)
			check(t, err)
			// Inject a real duplicate independent of the broker's two-minute
			// producer dedup window and delayed redelivery of the original.
			js, err := jetstream.New(nc)
			check(t, err)
			raw, err := json.Marshal(first.msg)
			check(t, err)
			_, err = js.Publish(ctx, "fs.v1.site.orders.research", raw)
			check(t, err)
			next := &reconcileOnly{Files: f}
			err = bus.Take(ctx, Department, next)
			if failure && !errors.Is(err, exchange.ErrUncertain) || !failure && err != nil || next.lookups != 1 {
				t.Fatal(err, next.lookups)
			}
			check(t, f.Poll(ctx, bus))
			check(t, f.Poll(ctx, bus))
			rec, err := bus.Lookup(ctx, "research-one")
			check(t, err)
			o := show(t, s, "one")
			if !rec.Matches(first.msg) || calls.Load() != 1 {
				t.Fatal(rec, calls.Load())
			}
			if failure {
				if rec.State != "unknown" || rec.Proof != "" || o.State != "unknown" || len(o.History) != 3 {
					t.Fatal(rec, o)
				}
				_, err = s.Do(ctx, "scout", office.Request{Action: "reconcile", Project: "site", ID: "one", Key: "timeout", Evidence: "provider-log", Text: "No result after timeout"})
				check(t, err)
				_, err = s.Do(ctx, "alice", office.Request{Action: "reject", Project: "site", ID: "one", Key: "reject", Text: "No usable sources"})
				check(t, err)
				_, err = js.Publish(ctx, "fs.v1.site.orders.research", raw)
				check(t, err)
				check(t, bus.Take(ctx, Department, next))
				rec, err = bus.Lookup(ctx, "research-one")
				check(t, err)
				if rec.State != "unknown" || rec.Proof != "" || show(t, s, "one").State != "rejected" || calls.Load() != 1 || next.lookups != 2 {
					t.Fatal(rec, calls.Load(), next.lookups)
				}
			} else if rec.State != "done" || o.State != "submitted" || len(o.History) != 4 || rec.Proof != o.History[3].Evidence {
				t.Fatal(rec, o)
			}
		})
	}
}
