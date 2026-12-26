package office

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Simulate loss of the final transaction after the adapter's own commit.
func TestDispatchReceiptRestart(t *testing.T) {
	for _, mode := range []string{"valid", "checksum", "bad-version", "bad-operation", "bad-actor", "bad-text", "changed-order", "adapter", "owner", "member", "no-row", "manual"} {
		t.Run(mode, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "office")
			cfg := roster(t)
			s := fixture(t, dir, cfg)
			p := plan()
			p.Audits = nil
			ok(t, s, "supervisor", issue("sweep", "cleanup", "janitor", "cache"))
			if _, err := s.db.Exec(`create temp trigger lose_finish before update on orders
 when json_extract(new.body,'$.state')='submitted' begin select raise(abort,'lost commit'); end`); err != nil {
				t.Fatal(err)
			}
			calls := 0
			adapters := s.LocalAdapters()
			adapters["cache-cleanup"] = func(context.Context, Job) (Finding, error) {
				calls++
				return Finding{"cleaned", "receipt1"}, nil
			}
			r, err := s.Dispatch(t.Context(), "supervisor", p, adapters)
			if err != nil || len(r.Unknown) != 1 || calls != 1 {
				t.Fatal(r, err, calls)
			}
			var payload []byte
			if err = s.db.QueryRow("select payload from office_dispatch_receipts").Scan(&payload); err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "checksum":
				_, err = s.db.Exec("update office_dispatch_receipts set checksum=zeroblob(32)")
			case "no-row":
				_, err = s.db.Exec("delete from office_dispatch_receipts")
			case "changed-order":
				_, err = s.db.Exec(`update orders set body=json_set(body,'$.expected','changed')`)
			case "adapter":
				p.Bindings[1].Adapter = "replacement"
				adapters["replacement"] = adapters["cache-cleanup"]
			case "owner":
				p.Supervisor = "replacement"
				cfg.Projects["site"]["replacement"] = cfg.Projects["site"]["supervisor"]
			case "member":
				cfg.Projects["site"]["janitor"] = Member{"other", "maintenance"}
			case "bad-version", "bad-operation", "bad-actor", "bad-text":
				var stored dispatchReceipt
				if err = json.Unmarshal(payload, &stored); err != nil {
					t.Fatal(err)
				}
				switch mode {
				case "bad-version":
					stored.Version++
				case "bad-operation":
					stored.Job.Operation = strings.Repeat("f", 64)
				case "bad-actor":
					stored.Job.Actor = "alice"
				case "bad-text":
					stored.Finding.Text = strings.Repeat("q", 4097)
				}
				payload, err = json.Marshal(stored)
				if err != nil {
					t.Fatal(err)
				}
				sum := sha256.Sum256(payload)
				_, err = s.db.Exec("update office_dispatch_receipts set payload=?,checksum=?", payload, sum[:])
			}
			if err != nil {
				t.Fatal(err)
			}
			if err = s.Close(); err != nil {
				t.Fatal(err)
			}
			s = fixture(t, dir, cfg)
			if mode == "manual" {
				rec := edit("sweep", "reconcile")
				rec.Text = "owner check"
				rec.Evidence = "external"
				ok(t, s, "janitor", rec)
			}
			s.now = func() time.Time { return time.Now().UTC().Add(48 * time.Hour) }
			for pass := 0; pass < 2; pass++ {
				r, err = s.Dispatch(t.Context(), p.Supervisor, p, adapters)
				if err != nil || calls != 1 {
					t.Fatal(err, calls)
				}
				if mode == "valid" && pass == 0 {
					if len(r.Recovered) != 1 || r.Recovered[0] != "sweep" || len(r.Submitted) != 1 || r.Submitted[0] != "sweep" {
						t.Fatal(r)
					}
				} else if len(r.Recovered)+len(r.Submitted) != 0 {
					t.Fatal(r)
				}
			}
			list, e := s.Dashboard(t.Context(), "site")
			if e != nil || len(list) != 1 {
				t.Fatal(list, e)
			}
			o := list[0]
			if mode == "valid" || mode == "manual" {
				expected := "receipt1"
				if mode == "manual" {
					expected = "external"
				}
				if o.State != "submitted" || len(o.History) != 4 || o.History[3].Evidence != expected {
					t.Fatal(o)
				}
			} else if o.State != "unknown" || len(o.History) != 3 {
				t.Fatal(o)
			}
		})
	}
}

func TestManualStartResourceGuard(t *testing.T) {
	for _, c := range []struct{ kind, sender, target, subject string }{
		{"cleanup", "supervisor", "janitor", "cache"}, {"capability", "coder", "browser", "browser"},
	} {
		t.Run(c.kind, func(t *testing.T) {
			s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
			for _, id := range []string{"first", "second"} {
				r := issue(id, c.kind, c.target, c.subject)
				r.Attempt = "attempt-" + id
				ok(t, s, c.sender, r)
			}
			ok(t, s, c.target, edit("first", "start"))
			fails(t, s, c.target, edit("second", "start"), ErrConflict)
			lost := edit("first", "unknown")
			lost.Evidence = "operation"
			ok(t, s, c.target, lost)
			fails(t, s, c.target, edit("second", "start"), ErrConflict)
			if c.kind == "cleanup" {
				ok(t, s, c.sender, issue("unrelated", c.kind, c.target, "go-cache"))
				ok(t, s, c.target, edit("unrelated", "start"))
			}
			rec := edit("first", "reconcile")
			rec.Text = "confirmed"
			rec.Evidence = "owner-check"
			ok(t, s, c.target, rec)
			ok(t, s, c.target, edit("second", "start"))
		})
	}
}
