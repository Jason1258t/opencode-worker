package worker

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	"forge.local/worker/config"
	"forge.local/worker/localstore"
)

func TestBudgetProtectsReceiptsAndQueue(t *testing.T) {
	for _, name := range []string{"history", "checkpoint"} {
		t.Run(name, func(t *testing.T) {
			f, _ := queuedDelivery(t)
			ctx := t.Context()
			f.cfg.Worker.Admission = &config.Admission{MinFreeMiB: 1, MaxStateMiB: 1, MaxHistoryMiB: 1}
			f.cfg.Worker.InitiallyPaused = true
			w, err := Open(ctx, f.cfg, Ports{Tasks: f.remote})
			must(t, err)
			f.w = w
			ref := st.Report{ProjectID: "site", ReportID: "report", AttemptID: "unresolved", Receipts: []st.Receipt{{OperationID: "push", Status: "unknown"}}}
			must(t, w.ports.Reports.Save(ctx, ref))
			if name == "history" {
				must(t, w.ports.Logs.Append(ctx, st.Event{ProjectID: "site", AttemptID: "unresolved", EventID: "evt", Text: strings.Repeat("x", 1<<20)}))
			} else {
				_, err = w.state.Exec("CREATE TABLE pressure(p BLOB); INSERT INTO pressure VALUES(zeroblob(1048576))")
				must(t, err)
			}
			_, err = w.Apply(Command{ID: "start", Actor: "local", Action: "resume"}, true, nil)
			must(t, err)
			for range 2 {
				w.provisioner.next = time.Time{}
				must(t, w.tick(ctx))
				f.statuses(t, "queued", "blocked")
				if s := w.Status(); s.Reason != name+" storage budget reached" || s.Reserved != 0 || s.Queued != 1 {
					t.Fatal(s)
				}
				w.Close()
				f.w = nil
				w, err = Open(ctx, f.cfg, Ports{Tasks: f.remote})
				must(t, err)
				f.w = w
			}
			if _, err = w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil); err != nil || !w.Status().Paused {
				t.Fatal(err)
			}
			got, err := w.ports.Reports.Get(ctx, ref.ProjectID, ref.ReportID)
			if err != nil || len(got.Receipts) != 1 || got.Receipts[0] != ref.Receipts[0] {
				t.Fatal("lost unknown receipt", err)
			}
			if name == "history" {
				events, _, err := w.ports.Logs.Read(ctx, "site", "unresolved", "", 2)
				if err != nil || len(events) != 1 || len(events[0].Text) != 1<<20 {
					t.Fatal("log truncated", err)
				}
			}
			f.cfg.Worker.Admission.MaxHistoryMiB = 4
			f.cfg.Worker.Admission.MaxStateMiB = 4
			w.Close()
			f.w = nil
			w, err = Open(ctx, f.cfg, Ports{Tasks: f.remote})
			must(t, err)
			f.w = w
			if !w.Status().Paused || w.Lookup("start").Phase != "applied" {
				t.Fatal("lost pause or receipt")
			}
			_, err = w.Apply(Command{ID: "continue", Actor: "local", Action: "resume"}, true, nil)
			must(t, err)
			must(t, w.tick(ctx))
			if len(w.durable.Attempts) != 1 || w.durable.Attempts[0].Claim.Key != f.parent {
				t.Fatal("queue was not resumed exactly once")
			}
		})
	}
}

func TestBudgetRejectsUnavailableHistory(t *testing.T) {
	f, _ := queuedDelivery(t)
	f.cfg.Worker.Admission = &config.Admission{MinFreeMiB: 1, MaxHistoryMiB: 1}
	h, err := localstore.Open(filepath.Join(t.TempDir(), "foreign"))
	must(t, err)
	defer h.Close()
	if w, err := Open(t.Context(), f.cfg, Ports{Tasks: f.remote, Logs: h, Sessions: h, Reports: h}); err == nil {
		w.Close()
		t.Fatal("missing local history silently ignored")
	} else if !errors.Is(err, ErrConfig) {
		t.Fatal(err)
	}
	f.statuses(t, "queued", "blocked")
}

func TestBudgetRejectsBrokenSidecar(t *testing.T) {
	f, _ := queuedDelivery(t)
	f.cfg.Worker.InitiallyPaused = true
	f.cfg.Worker.Admission = &config.Admission{MinFreeMiB: 1, MaxHistoryMiB: 1}
	w, e := Open(t.Context(), f.cfg, Ports{Tasks: f.remote})
	must(t, e)
	f.w = w
	path := f.cfg.History.Path + "-wal"
	must(t, os.Symlink(filepath.Join(t.TempDir(), "missing"), path))
	_, e = w.Apply(Command{ID: "resume", Actor: "local", Action: "resume"}, true, nil)
	must(t, e)
	must(t, w.tick(t.Context()))
	if w.Status().Reason != "history storage unavailable" {
		t.Fatal(w.Status())
	}
	f.statuses(t, "queued", "blocked")
}

func TestBudgetMeasuresLocalPaths(t *testing.T) {
	dir := t.TempDir()
	policy := config.Admission{MinFreeMiB: 1}
	must(t, os.WriteFile(filepath.Join(dir, "state.db"), nil, 0600))
	missing := filepath.Join(dir, "missing")
	for _, tc := range []struct {
		files storageFiles
		want  string
	}{
		{storageFiles{history: missing}, "history disk space unavailable"},
		{storageFiles{tasks: missing}, "tasks disk space unavailable"},
		{storageFiles{delivery: filepath.Join(dir, "state.db")}, "delivery storage unavailable"},
		{storageFiles{artifacts: filepath.Join(dir, "state.db")}, "artifacts storage unavailable"},
		{storageFiles{artifacts: filepath.Join(missing, "subdir")}, ""},
	} {
		if got := tc.files.reason(policy, dir); got != tc.want {
			t.Fatalf("got %q, want %q", got, tc.want)
		}
	}
}
