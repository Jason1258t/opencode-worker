package worker

import (
	"context"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	st "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
)

func psiSample(avg string) *fstest.MapFile {
	return &fstest.MapFile{Data: []byte("some avg10=" + avg + " avg60=4.00 avg300=0.11 total=2321\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")}
}

func TestAdmissionSensors(t *testing.T) {
	dir := t.TempDir()
	policy := config.Admission{MinFreeMiB: 1}
	if got := admissionReason(policy, filepath.Join(dir, "missing"), nil); got != "workspace disk space unavailable" {
		t.Fatal(got)
	}
	policy.MinFreeMiB = 2147483647
	if got := admissionReason(policy, dir, nil); got != "workspace disk space below minimum" {
		t.Fatal(got)
	}
	policy.MinFreeMiB = 1
	if got := admissionReason(policy, dir, nil); got != "" {
		t.Fatal("disk-only admission", got)
	}
	policy.PSI = &config.Pressure{CPU: 80, Memory: 10, IO: 30}
	sensors := fstest.MapFS{"cpu": psiSample("79.99"), "memory": psiSample("9.99"), "io": psiSample("29.99")}
	for name, threshold := range map[string]string{"cpu": "80.00", "memory": "10.01", "io": "30.00"} {
		healthy := sensors[name]
		sensors[name] = psiSample(threshold)
		if got := admissionReason(policy, dir, sensors); got != name+" pressure too high" {
			t.Fatal(name, got)
		}
		delete(sensors, name)
		if got := admissionReason(policy, dir, sensors); got != name+" pressure unavailable" {
			t.Fatal(name, got)
		}
		sensors[name] = healthy
		if got := admissionReason(policy, dir, sensors); got != "" {
			t.Fatal(name, got)
		}
	}
	for _, bad := range []string{"", "full avg10=0.00", "some avg10=1 avg10=0", "some avg10=NaN", "some avg10=-1", "some avg10=101", "some avg10=1.2.3", "some avg60=0.00"} {
		if _, ok := pressureAvg10(bad); ok {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestAdmissionKeepsQueueAndActiveContractor(t *testing.T) {
	ctx := t.Context()
	f, _ := queuedDelivery(t)
	f.cfg.Worker.InitiallyPaused = true
	f.cfg.Worker.Admission = &config.Admission{MinFreeMiB: 1, PSI: &config.Pressure{CPU: 80, Memory: 10, IO: 30}}
	gate := testGate{"v1", func(context.Context, [4]string) ([]st.Receipt, error) { return nil, nil }}
	w, err := Open(ctx, f.cfg, Ports{Tasks: f.remote, Delivery: gate})
	must(t, err)
	f.w = w
	sensors := fstest.MapFS{"cpu": psiSample("81.04"), "memory": psiSample("0.00"), "io": psiSample("0.00")}
	w.provisioner.pressure = sensors
	_, err = w.Apply(Command{ID: "start", Actor: "local", Action: "resume"}, true, nil)
	must(t, err)
	scan := func() {
		w.provisioner.next = time.Time{}
		must(t, w.tick(ctx))
	}
	for range 2 {
		scan()
		f.statuses(t, "queued", "blocked")
		if s := w.Status(); s.Reason != "cpu pressure too high" || s.Queued != 1 || s.Reserved != 0 || len(w.durable.Attempts) != 0 {
			t.Fatal("pressure claimed a queued task", s)
		}
	}
	rev := w.Status().Revision
	sensors["cpu"] = psiSample("invalid")
	scan()
	if s := w.Status(); s.Reason != "cpu pressure unavailable" || s.Revision <= rev || s.Queued != 1 {
		t.Fatal("sensor loss", s)
	}
	sensors["cpu"] = psiSample("0.01")
	scan()
	if s := w.Status(); s.Active != 1 || s.Queued != 0 || len(w.durable.Attempts) != 1 {
		t.Fatal("recovery", s)
	}
	first := w.durable.Attempts[0]
	due, root := first.Due, first.Workspace
	independent, err := f.remote.Create(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "third"}, "site", ts.Fields{Title: "ACCEPT"})
	must(t, err)
	_, err = f.remote.Enqueue(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "third-queue"}, independent.Key, independent.Revision)
	must(t, err)
	sensors["memory"] = psiSample("11.00")
	scan()
	f.until(t, "delivering")
	f.statuses(t, "running", "blocked")
	if s := w.Status(); s.Reason != "memory pressure too high" || s.Reserved != 1 || s.Queued != 1 || first.Due != due || first.Workspace != root || first.Cancel {
		t.Fatal("active attempt affected", s)
	}
	sensors["memory"] = psiSample("0.00")
	scan()
	scan()
	if s := w.Status(); s.Reserved != 2 || s.Queued != 0 || len(w.durable.Attempts) != 2 || w.durable.Attempts[1].Claim.Key != independent.Key {
		t.Fatal("duplicate wake or missing recovery", s)
	}
}

func TestAdmissionDiskRefusalAcrossRestart(t *testing.T) {
	f, _ := queuedDelivery(t)
	f.cfg.Worker.Admission = &config.Admission{MinFreeMiB: 2147483647}
	for range 2 {
		w, err := Open(t.Context(), f.cfg, Ports{Tasks: f.remote})
		must(t, err)
		s := w.Status()
		w.Close()
		if s.Reason != "workspace disk space below minimum" || s.Queued != 1 || s.Reserved != 0 {
			t.Fatal("disk refusal", s)
		}
		f.statuses(t, "queued", "blocked")
	}
	f.cfg.Worker.Admission.MinFreeMiB = 1
	if a := f.open(t, nil); a.Stage != "running" || a.Claim.Key != f.parent {
		t.Fatal("recovered a different task")
	}
}

func TestAdmissionSkipsSyntheticContractor(t *testing.T) {
	f, _ := queuedDelivery(t)
	f.cfg = demoFixture(t, t.TempDir())
	f.cfg.Worker.Admission = &config.Admission{MinFreeMiB: 2147483647}
	if a := f.open(t, nil); a.Stage != "running" || a.Git != nil {
		t.Fatal("demo should not depend on host pressure")
	}
}
