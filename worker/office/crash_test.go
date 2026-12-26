package office

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The child kills itself at a known boundary. No deferred Close, database
// checkpoint, or application cleanup may run between the write and death.
func TestOrderCrash(t *testing.T) {
	if os.Getenv("FORGE_TEST_OFFICE_CHILD") == "1" {
		dir := os.Getenv("FORGE_TEST_OFFICE_PATH")
		s := fixture(t, dir, roster(t))
		switch os.Getenv("FORGE_TEST_OFFICE_PHASE") {
		case "running":
			ok(t, s, "janitor", edit("sweep", "start"))
		case "uncommitted":
			tx, err := s.db.Begin()
			if err != nil {
				t.Fatal(err)
			}
			if _, err = tx.Exec("delete from orders"); err != nil {
				t.Fatal(err)
			}
		case "receipt":
			p := plan()
			p.Audits = nil
			bindings, e := s.validatePlan("supervisor", p, s.LocalAdapters())
			if e != nil {
				t.Fatal(e)
			}
			j, fn, e := s.reserve(t.Context(), p, bindings)
			if e != nil || fn == nil {
				t.Fatal("missing reservation", e)
			}
			if e = s.recordReceipt(t.Context(), p, j, Finding{Text: "confirmed by adapter", Evidence: "simulated-receipt"}); e != nil {
				t.Fatal(e)
			}
		case "effect":
			p := plan()
			p.Audits = nil
			adapters := s.LocalAdapters()
			adapters["cache-cleanup"] = func(_ context.Context, j Job) (Finding, error) {
				if err := os.WriteFile(filepath.Join(dir, "external"), []byte(j.Operation), 0600); err != nil {
					t.Fatal(err)
				}
				_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
				panic("kill failed")
			}
			_, _ = s.Dispatch(t.Context(), "supervisor", p, adapters)
			t.Fatal("missing operation")
		default:
			t.Fatal("bad phase")
		}
		_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
		t.Fatal("kill failed")
	}
	for _, phase := range []string{"uncommitted", "running", "effect", "receipt"} {
		t.Run(phase, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "office")
			s := fixture(t, dir, roster(t))
			claim := issue("sweep", "cleanup", "janitor", "cache")
			ok(t, s, "supervisor", claim)
			s.Close()
			cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestOrderCrash$")
			cmd.Env = append(os.Environ(), "FORGE_TEST_OFFICE_CHILD=1", "FORGE_TEST_OFFICE_PATH="+dir, "FORGE_TEST_OFFICE_PHASE="+phase)
			output, err := cmd.CombinedOutput()
			failed, okExit := err.(*exec.ExitError)
			if !okExit || failed.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
				t.Fatalf("expected SIGKILL %v %s", err, output)
			}
			restored := fixture(t, dir, roster(t))
			var syncLevel int
			if err := restored.db.QueryRow("pragma synchronous").Scan(&syncLevel); err != nil || syncLevel < 2 {
				t.Fatal(syncLevel, err)
			}
			restored.now = func() time.Time { return time.Now().UTC() }
			fails(t, restored, "janitor", Request{Action: "recovery"}, ErrDenied)
			inv := ok(t, restored, "supervisor", Request{Action: "recovery"}).Recovery
			if len(inv.Items) != 1 || inv.Items[0].ID != "sweep" {
				t.Fatal(inv)
			}
			expected := map[string]string{"uncommitted": "await_dispatch", "running": "check_owner", "effect": "reconcile", "receipt": "reconcile"}
			if inv.Items[0].Next != expected[phase] {
				t.Fatal(inv.Items)
			}
			replay := ok(t, restored, "supervisor", claim)
			if !replay.Replay || replay.Order.State != inv.Items[0].State {
				t.Fatal(replay)
			}
			p := plan()
			p.Audits = nil
			if phase == "uncommitted" {
				return
			}
			adapters := restored.LocalAdapters()
			adapters["cache-cleanup"] = func(context.Context, Job) (Finding, error) {
				t.Fatal("repeated effect after crash")
				return Finding{}, nil
			}
			if _, err := restored.Dispatch(t.Context(), "supervisor", p, adapters); err != nil {
				t.Fatal(err)
			}
			if phase == "receipt" {
				recovered := ok(t, restored, "janitor", Request{Action: "show", ID: "sweep"}).Order
				if recovered.State != "submitted" || len(recovered.History) != 4 || recovered.History[3].Evidence != "simulated-receipt" {
					t.Fatal("lost adapter result")
				}
				next := pass(t, restored, p)
				if len(next.Recovered)+len(next.Submitted) != 0 {
					t.Fatal("replayed receipt twice")
				}
			}
			if phase == "effect" {
				evidence, e := os.ReadFile(filepath.Join(dir, "external"))
				if e != nil || string(evidence) != replay.Order.History[2].Evidence {
					t.Fatal("evidence mismatch", e)
				}
				action := edit("sweep", "reconcile")
				action.Text = "Observed matching external receipt"
				action.Evidence = string(evidence)
				ok(t, restored, "janitor", action)
				inv = ok(t, restored, "supervisor", Request{Action: "recovery"}).Recovery
				if inv.Items[0].Next != "await_review" {
					t.Fatal(inv)
				}
				ok(t, restored, "supervisor", edit("sweep", "approve"))
				if len(ok(t, restored, "supervisor", Request{Action: "recovery"}).Recovery.Items) != 0 {
					t.Fatal("approved in queue")
				}
			}
		})
	}
}

func TestRecoveryPage(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	for i := 0; i < 201; i++ {
		ok(t, s, "supervisor", issue(fmt.Sprintf("q%03d", i), "cleanup", "janitor", "cache"))
	}
	a := ok(t, s, "supervisor", Request{Action: "recovery"}).Recovery
	b := ok(t, s, "supervisor", Request{Action: "recovery", ID: a.After}).Recovery
	if len(a.Items) != 200 || a.After != "q199" || len(b.Items) != 1 || b.Items[0].ID != "q200" || b.After != "" {
		t.Fatal("missing recovery item")
	}
}
