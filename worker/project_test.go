package worker

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/delivery"
	"forge.local/worker/internal/runner"
	"forge.local/worker/tasksqlite"
)

func writeProjectJSON(t *testing.T, path string, value any) {
	t.Helper()
	data, err := json.Marshal(value)
	must(t, err)
	must(t, os.WriteFile(path, data, 0600))
}

func newProjectDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	must(t, os.Chmod(dir, 0700))
	t.Setenv("FS_PROJECTS_DIR", dir)
	return dir
}

func makeProject(t *testing.T, dir, id string) (runner.Profile, delivery.Profile) {
	t.Helper()
	base := filepath.Join(dir, id)
	repo, target := filepath.Join(base, "repo"), filepath.Join(base, "work.git")
	must(t, os.MkdirAll(repo, 0700))
	chainGit(t, repo, "init", "--template=", "-b", "work")
	chainGit(t, repo, "-c", "user.name=fixture", "-c", "user.email=t@invalid", "commit", "--allow-empty", "-m", id)
	chainGit(t, repo, "clone", "--bare", "--local", "--no-hardlinks", "--template=", "--", repo, target)
	p := runner.Profile{Version: 1, ProjectID: id, Repository: repo, Commit: chainGit(t, repo, "rev-parse", "HEAD"), Isolation: "trusted",
		Argv: []string{"/usr/bin/tee", "answer.txt"}, VerifyArgv: []string{"/usr/bin/grep", id, "answer.txt"}, Paths: []string{"answer.txt"}, TimeoutMS: 90000}
	d := delivery.Profile{Version: 1, ProjectID: id, Reviewer: "qa", Publisher: "ops", Chain: &delivery.ChainPolicy{BaseCommit: p.Commit},
		Steps: []delivery.Step{{Kind: "merge", Target: target, Ref: "work"}}}
	writeProjectJSON(t, filepath.Join(base, "contractor.json"), p)
	writeProjectJSON(t, filepath.Join(base, "delivery.json"), d)
	return p, d
}

func TestDynamicProjectsAndRecovery(t *testing.T) {
	ctx, dir := t.Context(), newProjectDir(t)
	path := filepath.Join(t.TempDir(), "worker.yaml")
	must(t, config.Init(path))
	cfg, err := config.Load(path)
	must(t, err)
	db, err := tasksqlite.Open(filepath.Join(t.TempDir(), "tasks.db"))
	must(t, err)
	defer db.Close()
	open := func() *Worker {
		w, err := Open(ctx, cfg, Ports{Tasks: db})
		must(t, err)
		return w
	}
	w := open()
	defer func() {
		if w != nil {
			w.Close()
		}
	}()
	scan := func() {
		w.provisioner.next = time.Time{}
		must(t, w.tick(ctx))
	}
	queue := func(id, key string) {
		v, err := db.Create(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "new-" + key}, id, ts.Fields{Title: id})
		must(t, err)
		_, err = db.Enqueue(ctx, ts.Write{ActorID: "owner", IdempotencyKey: "enqueue-" + key}, v.Key, v.Revision)
		must(t, err)
	}
	var plans []delivery.Profile
	for i, id := range []string{"alpha", "beta"} {
		p, plan := makeProject(t, dir, id)
		plans = append(plans, plan)
		q := Request{Version: 1, WorkerID: "home", Op: "project init", Key: "init-" + id, Args: []string{id}, Root: dir}
		if _, err := w.Local(ctx, q); !errors.Is(err, ErrForbidden) {
			t.Fatal("foreign checkout registered", err)
		}
		q.Root = p.Repository
		_, err := w.Local(ctx, q)
		must(t, err)
		queue(id, id)
		queue(id, id+"-another")
		scan()
		if len(w.durable.Attempts) != i {
			t.Fatal("demo or incomplete project admitted")
		}
		must(t, os.WriteFile(filepath.Join(dir, id, "READY"), []byte("v1\n"), 0600))
		scan()
		if len(w.durable.Attempts) != i+1 {
			t.Fatal("project not admitted or chain not serialized", id)
		}
		a := w.durable.Attempts[i]
		if a.Claim.ProjectID != id || a.Git == nil || a.Git.ProfileID != p.Digest() || a.Git.Commit != p.Commit {
			t.Fatal("wrong project selected")
		}
	}
	wait := func(a *attempt, stage string) {
		deadline := time.Now().Add(15 * time.Second)
		for a.Stage != stage {
			if time.Now().After(deadline) || a.Stage == "interrupted" {
				t.Fatalf("want %s, got %s (%s)", stage, a.Stage, a.Git.Result.Reason)
			}
			must(t, w.tick(ctx))
			time.Sleep(10 * time.Millisecond)
		}
	}
	pending := func(id string, want int) {
		t.Helper()
		list, err := w.pendingDeliveries(ctx, id)
		must(t, err)
		if len(list) != want || want > 0 && list[0].ProjectID != id {
			t.Fatalf("unexpected candidates for %s: %v", id, list)
		}
	}
	for i, a := range w.durable.Attempts {
		wait(a, "delivering")
		pending(plans[i].ProjectID, 1)
	}
	_, err = w.Apply(Command{ID: "pause", Actor: "local", Action: "pause"}, true, nil)
	must(t, err)
	// A replacement Contractor must not inherit an existing package.
	beta := filepath.Join(dir, "beta", "contractor.json")
	raw, err := os.ReadFile(beta)
	must(t, err)
	must(t, os.WriteFile(beta, []byte(strings.Replace(string(raw), "90000", "80000", 1)), 0600))
	pending("beta", 0)
	pending("alpha", 1)
	must(t, os.WriteFile(beta, raw, 0600))
	a := w.durable.Attempts[0]
	w.Close()
	w = nil
	// Publish only alpha during downtime. Replace beta's otherwise valid plan.
	id := a.Claim.AttemptID
	service := delivery.Service{StateDir: filepath.Join(cfg.Worker.DataDir, "delivery"), Adapters: delivery.LocalAdapters()}
	plan, err := plans[0].ForVerified(id, a.Git.Commit, a.Git.Result.Tree)
	must(t, err)
	patch := filepath.Join(a.Workspace, "result.patch")
	order := delivery.Order{ID: id, ProjectID: "alpha", Owner: "qa", ExpiresAt: a.Due, SHA256: a.Git.Result.SHA256}
	_, err = service.Review(plan, delivery.AcceptanceOrder{Order: order, TaskID: a.Claim.TaskID, AttemptID: id}, "qa", patch, true, "passed")
	must(t, err)
	order.ID, order.Owner = "ship-"+id, "ops"
	_, err = service.Deliver(ctx, plan, delivery.DeliveryOrder{Order: order, AcceptanceID: id, Actions: []string{"merge"}}, "ops", patch)
	must(t, err)
	plans[1].Publisher = "other"
	writeProjectJSON(t, filepath.Join(dir, "beta", "delivery.json"), plans[1])
	w = open()
	wait(w.durable.Attempts[0], "closed")
	if !w.Status().Paused || len(w.durable.Attempts) != 2 || w.durable.Attempts[0].Status != "completed" || w.durable.Attempts[1].Stage != "interrupted" {
		t.Fatal("lost pause, replayed execution or switched delivery plan")
	}
	pending("alpha", 0)
	pending("beta", 0)
	for i, status := range []string{"done", "running"} {
		card, err := db.Get(ctx, w.durable.Attempts[i].Claim.Key)
		must(t, err)
		if card.Status != status {
			t.Fatal(card.Status)
		}
	}
}

func TestProjectAdmission(t *testing.T) {
	dir := newProjectDir(t)
	f, _ := queuedDelivery(t)
	p, d := makeProject(t, dir, "alpha")
	base := filepath.Dir(p.Repository)
	marker := filepath.Join(base, "READY")
	profile := filepath.Join(base, "contractor.json")
	raw, err := os.ReadFile(profile)
	must(t, err)
	must(t, config.ValidateContractorJSON(raw, base))
	reject := func() {
		t.Helper()
		if _, err := f.cfg.Project(dir, "alpha"); err == nil {
			t.Fatal("unsafe profile accepted")
		}
	}
	for _, input := range []string{"v1", "v1\r\n", "v1\n\n"} {
		must(t, os.WriteFile(marker, []byte(input), 0600))
		reject()
	}
	must(t, os.WriteFile(marker, []byte("v1\n"), 0600))
	_, err = f.cfg.Project(dir, "alpha")
	must(t, err)
	for _, bad := range []string{"version: 1", string(raw) + "{}", strings.Replace(string(raw), "{", `{"Version":1,`, 1), strings.Replace(string(raw), "{", `{"extra":true,`, 1), strings.Replace(string(raw), p.Repository, "repo", 1)} {
		if config.ValidateContractorJSON([]byte(bad), base) == nil {
			t.Fatal("accepted invalid JSON")
		}
		must(t, os.WriteFile(profile, []byte(bad), 0600))
		reject()
	}
	must(t, os.WriteFile(profile, raw, 0600))
	for _, path := range []string{marker, profile, filepath.Join(base, "delivery.json"), filepath.Join(base, "work.git"), filepath.Join(p.Repository, ".git"), p.Repository, base} {
		must(t, os.Rename(path, path+".real"))
		must(t, os.Symlink(path+".real", path))
		reject()
		must(t, os.Remove(path))
		must(t, os.Rename(path+".real", path))
	}
	for _, id := range []string{"Alpha", "a.b", "../alpha", "1", strings.Repeat("x", 42)} {
		if _, err := config.ProjectRoot(dir, id); err == nil {
			t.Fatal(id)
		}
	}
	d.Steps[0].Target = filepath.Join(dir, "beta", "work.git")
	writeProjectJSON(t, filepath.Join(base, "delivery.json"), d)
	reject()
	must(t, os.Chmod(dir, 0755))
	if _, _, err := f.cfg.Doctor(true); err == nil {
		t.Fatal("public root accepted")
	}
}

func TestDynamicProjectsPreservePrimary(t *testing.T) {
	dir := newProjectDir(t)
	f, repo := queuedDelivery(t)
	_, _ = makeProject(t, dir, "site")
	must(t, os.WriteFile(filepath.Join(dir, "site", "READY"), []byte("v1\n"), 0600))
	a := f.open(t, nil)
	repo, err := filepath.EvalSymlinks(repo)
	must(t, err)
	if a.Git == nil || a.Git.DeliveryID != "" || a.Git.Chain || f.w.supervisor.contractor.Repository != repo {
		t.Fatal("dynamic profile shadowed primary")
	}
	db, err := tasksqlite.Open(filepath.Join(t.TempDir(), "tasks.db"))
	must(t, err)
	defer db.Close()
	_, err = db.RegisterProject(t.Context(), ts.Write{ActorID: "owner", IdempotencyKey: "reg"}, "site", repo)
	must(t, err)
	cfg := f.cfg
	cfg.Modules = nil
	cfg.Worker.DataDir = filepath.Join(t.TempDir(), "state")
	other, err := Open(t.Context(), cfg, Ports{Tasks: db})
	must(t, err)
	defer other.Close()
	if _, ok := other.project(t.Context(), "site"); ok {
		t.Fatal("admitted dynamic profile with a mismatched TaskService root")
	}
}
