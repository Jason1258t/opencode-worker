package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	st "forge.local/contracts/storage/v1"
	"forge.local/dispatch"
	"forge.local/exchange"
	"forge.local/exchange/brokertest"
	"forge.local/worker"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func projectsDir(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	check(t, err)
	check(t, os.Chmod(root, 0700))
	return root
}

func writeJSON(t *testing.T, path string, v any) {
	t.Helper()
	raw, err := json.Marshal(v)
	check(t, err)
	check(t, os.WriteFile(path, raw, 0600))
}

func setup(t *testing.T, root, id string) project {
	t.Helper()
	dir := filepath.Join(root, id)
	repo := filepath.Join(dir, "work.git")
	check(t, os.MkdirAll(repo, 0700))
	p := project{
		dir:    dir,
		policy: dispatch.Policy{Project: id, Contractor: "coder", Destination: "staging"},
		roster: office.Config{
			Projects: map[string]map[string]office.Member{id: {
				"coder":   {Department: "engineering", Role: "contractor"},
				"qa":      {Department: "checks", Role: "acceptance"},
				"release": {Department: "operations", Role: "delivery"},
			}},
			Policies: map[string]office.Policy{id: {Destinations: []string{"staging"}}},
		},
		profile: delivery.Profile{Version: 1, ProjectID: id, Reviewer: "qa", Publisher: "release",
			Chain: &delivery.ChainPolicy{BaseCommit: strings.Repeat("a", 40)},
			Steps: []delivery.Step{{Kind: "merge", Target: repo, Ref: "work"}}},
	}
	writeJSON(t, filepath.Join(dir, "dispatch.json"), p.policy)
	writeJSON(t, filepath.Join(dir, "roster.json"), p.roster)
	writeJSON(t, filepath.Join(dir, "delivery.json"), p.profile)
	return p
}

func publish(t *testing.T, p project) {
	t.Helper()
	check(t, os.WriteFile(filepath.Join(p.dir, "READY"), []byte("v1\n"), 0600))
}

func TestScanOnlyCompleteLocalProjects(t *testing.T) {
	root := projectsDir(t)
	for _, id := range []string{"main", "Bad", "9bad", "a.b", strings.Repeat("a", 42), "valid_1-a"} {
		publish(t, setup(t, root, id))
	}
	p := setup(t, root, "partial")
	expectOne := func() {
		t.Helper()
		found, err := scan(root, "main")
		check(t, err)
		if len(found) != 1 || found["valid_1-a"].policy.Project != "valid_1-a" {
			t.Fatalf("unexpected projects %v", found)
		}
	}
	expectOne()
	for _, marker := range []string{"", "v1", "v1\n\n", "v2\n"} {
		check(t, os.WriteFile(filepath.Join(p.dir, "READY"), []byte(marker), 0600))
		expectOne()
	}
	publish(t, p)
	for _, name := range []string{"READY", "dispatch.json", "roster.json", "delivery.json", "work.git", "office", ""} {
		path := filepath.Join(p.dir, name)
		if name == "office" {
			check(t, os.Mkdir(path, 0700))
		}
		tmp := filepath.Join(root, ".backup")
		check(t, os.Rename(path, tmp))
		check(t, os.Symlink(tmp, path))
		expectOne()
		check(t, os.Remove(path))
		check(t, os.Rename(tmp, path))
	}
	sidecar := filepath.Join(p.dir, "office", "office.db-wal")
	check(t, os.Symlink(filepath.Join(root, "other"), sidecar))
	expectOne()
	check(t, os.Remove(sidecar))
	path := filepath.Join(p.dir, "dispatch.json")
	for _, raw := range []string{`{"project":`, `{"project":"partial","Project":"partial"}`, `{"project":"partial","extra":0}`, `{"project":"partial"} {}`, `{"project":"other"}`} {
		check(t, os.WriteFile(path, []byte(raw), 0600))
		expectOne()
	}
	writeJSON(t, path, p.policy)
	foreign := p.profile
	foreign.ProjectID = "other"
	writeJSON(t, filepath.Join(p.dir, "delivery.json"), foreign)
	expectOne()
	foreign = p.profile
	foreign.Chain = nil
	writeJSON(t, filepath.Join(p.dir, "delivery.json"), foreign)
	expectOne()
	foreign = p.profile
	foreign.Steps = []delivery.Step{{Kind: "merge", Target: filepath.Join(root, "main", "work.git"), Ref: "work"}}
	writeJSON(t, filepath.Join(p.dir, "delivery.json"), foreign)
	expectOne()
	writeJSON(t, filepath.Join(p.dir, "delivery.json"), p.profile)
	p.roster.Projects["other"] = p.roster.Projects["partial"]
	writeJSON(t, filepath.Join(p.dir, "roster.json"), p.roster)
	expectOne()
	link := filepath.Join(t.TempDir(), "projects")
	check(t, os.Symlink(root, link))
	for _, bad := range []string{"relative", link, root} {
		if bad == root {
			check(t, os.Chmod(root, 0755))
		}
		if _, err := scan(bad, "main"); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}

type source struct {
	items map[string]worker.DeliveryCandidate
	files map[string]worker.File
}

func (s *source) Pending(_ context.Context, id string) ([]worker.DeliveryCandidate, error) {
	if s.items == nil {
		return nil, nil
	}
	return []worker.DeliveryCandidate{s.items[id]}, nil
}
func (s *source) Artifact(_ context.Context, id string) (worker.File, error) {
	if s.items == nil {
		return worker.File{}, delivery.ErrDenied
	}
	return s.files[id], nil
}

func git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %s: %v", args, out, err)
	}
	return string(out)
}

func (s *source) seed(t *testing.T, p project, journal string) {
	t.Helper()
	id := p.policy.Project
	work := t.TempDir()
	git(t, work, "init", "-q", "--template=", "-b", "work")
	git(t, work, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed", "--allow-empty")
	base := strings.TrimSpace(git(t, work, "rev-parse", "HEAD"))
	git(t, work, "clone", "-q", "--bare", "--no-hardlinks", "--template=", ".", p.profile.Steps[0].Target)
	p.profile.Chain.BaseCommit = base
	writeJSON(t, filepath.Join(p.dir, "delivery.json"), p.profile)
	check(t, os.WriteFile(filepath.Join(work, "result"), []byte(id+"\n"), 0600))
	git(t, work, "add", "result")
	tree := strings.TrimSpace(git(t, work, "write-tree"))
	patch := []byte(git(t, work, "diff", "--cached", "--full-index", base))
	digest := fmt.Sprintf("%x", sha256.Sum256(patch))
	gate, err := delivery.NewGate(journal, p.profile)
	check(t, err)
	s.files[id] = worker.File{Meta: st.Object{ProjectID: id, ArtifactID: id, SizeBytes: int64(len(patch)), SHA256: digest}, Data: patch}
	s.items[id] = worker.DeliveryCandidate{ProjectID: id, TaskID: "task", AttemptID: "run1", ArtifactID: id, SHA256: digest, DeliveryID: gate.Identity(), ProfileID: strings.Repeat("b", 64), Due: time.Now().UTC().Add(time.Hour), BaseCommit: base, Tree: tree}
}

func eventually(t *testing.T, ok func() bool) {
	t.Helper()
	until := time.Now().Add(15 * time.Second)
	for time.Now().Before(until) {
		if ok() {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatal("timed out")
}

func TestHotAddAndRestart(t *testing.T) {
	nc, restart := brokertest.Start(t)
	root, journal := projectsDir(t), filepath.Join(t.TempDir(), "delivery")
	t.Setenv("FS_PROJECTS_DIR", root)
	main := setup(t, root, "main")
	a, b := setup(t, root, "alpha"), setup(t, root, "beta")
	src := &source{items: map[string]worker.DeliveryCandidate{}, files: map[string]worker.File{}}
	src.seed(t, main, journal)
	src.seed(t, a, journal)
	src.seed(t, b, journal)
	start := func() func() {
		h := host{nc.ConnectedUrl(), nc.Opts.Token, journal, src}
		s, err := office.Open(filepath.Join(main.dir, "office"), main.roster)
		check(t, err)
		d, err := dispatch.New(main.policy, main.roster, main.profile, journal, src, s)
		check(t, err)
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		go func() {
			defer close(done)
			defer s.Close()
			if err := h.run(ctx, "main", d); err != nil {
				t.Errorf("primary dispatcher: %v", err)
			}
		}()
		stop := func() { cancel(); <-done }
		t.Cleanup(stop)
		return stop
	}
	publish(t, a)
	stop := start()
	service := delivery.Service{StateDir: journal}
	delivered := func(p project) bool {
		r, err := service.Status(p.policy.Project, "run1")
		if err != nil || len(r.Receipts) != 1 || r.Receipts[0].Status != "confirmed" {
			return false
		}
		bus, err := exchange.Open(t.Context(), nc, p.policy.Project, "delivery")
		check(t, err)
		receipt, err := bus.Lookup(t.Context(), r.Delivery.ID)
		return err == nil && receipt.State == "done"
	}
	eventually(t, func() bool { return delivered(main) && delivered(a) })
	if _, err := os.Stat(filepath.Join(b.dir, "office")); !os.IsNotExist(err) {
		t.Fatal("opened incomplete project")
	}
	publish(t, b)
	eventually(t, func() bool { return delivered(b) })
	stop()
	src.items, src.files = nil, nil
	nc = restart()
	stop = start()
	defer stop()
	var previous string
	for _, p := range []project{main, a, b} {
		id := p.policy.Project
		repo := p.profile.Steps[0].Target
		if git(t, repo, "show", "work:result") != id+"\n" || git(t, repo, "rev-list", "--count", "work") != "2\n" {
			t.Fatal("wrong project or repeated publication")
		}
		s, err := office.Open(filepath.Join(p.dir, "office"), p.roster)
		check(t, err)
		defer s.Close()
		r, err := service.Status(id, "run1")
		check(t, err)
		bus, err := exchange.Open(t.Context(), nc, id, "delivery")
		check(t, err)
		receipt, err := bus.Lookup(t.Context(), r.Delivery.ID)
		check(t, err)
		eventually(t, func() bool {
			o, err := s.Do(t.Context(), "release", office.Request{Project: id, Action: "show", ID: r.Delivery.ID})
			check(t, err)
			if o.Order.State != "approved" {
				return false
			}
			if receipt.State != "done" || receipt.Proof == previous || len(o.Order.History) != 5 || o.Order.History[3].Evidence != receipt.Proof {
				t.Fatalf("recovery mismatch %s %v %v", id, receipt, o.Order)
			}
			return true
		})
		previous = receipt.Proof
	}
}
