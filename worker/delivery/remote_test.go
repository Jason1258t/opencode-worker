package delivery

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"forge.local/worker/gitremote"
)

func remoteFixture(t *testing.T) (fixture, *Gate) {
	t.Helper()
	f, _, repo, _ := chainFixture(t)
	for _, action := range []string{"branch", "pull_request"} {
		f.profile.Steps = append(f.profile.Steps, Step{action, repo, "forge/issue-5"})
		f.order.Actions = append(f.order.Actions, action)
	}
	return f, f.gate(t)
}

// Probe the adapter boundary without making a network request. A single PR
// follows the head of both commits, so only the first task may create it.
func TestRemoteChainRecoveryAndNextTask(t *testing.T) {
	f, g := remoteFixture(t)
	root := f.profile.Chain.BaseCommit
	first := chainCandidate(t, f, root, "run1")
	var pushes, creates int
	var published string
	adapter := remoteGit{func(ctx context.Context, action, project, repo, head, parent, commit string, apply bool) (string, error) {
		if ctx.Err() != nil || project != "site" || repo != f.profile.Steps[0].Target || head != "forge/issue-5" ||
			git(t, repo, "rev-parse", "main") != commit+"\n" || git(t, repo, "rev-parse", "main^") != parent+"\n" {
			t.Fatal("wrong commit or target")
		}
		if action == "branch" {
			if apply {
				if published != "" && published != parent {
					t.Fatal("repeat push")
				}
				pushes++
				published = commit
			}
			if published == commit {
				return "refs/heads/" + head + " " + commit, nil
			}
			return "", nil
		}
		if action != "pull_request" || published != commit {
			t.Fatal("PR before push")
		}
		if apply {
			creates++
		}
		if creates > 0 {
			return "https://github.com/test/project/pull/42 " + commit, nil
		}
		return "", nil
	}}
	checkBlocked := func() {
		t.Helper()
		first.checkGate(t, g, Record{})
		_, _, err := g.NextBase(t.Context(), "site", root)
		want(t, err, ErrUnknown)
		_, base, err := g.CurrentBase(t.Context(), "site", root, "run1")
		must(t, err)
		if base != root {
			t.Fatal("advanced running base")
		}
	}
	first.accept(t)
	// Local-only service must not write even the first step of this plan.
	_, err := first.deliver()
	want(t, err, ErrUnsupported)
	if git(t, f.profile.Steps[0].Target, "rev-parse", "main") != root+"\n" {
		t.Fatal("premature local merge")
	}
	first.Adapters["branch"] = &lost{Adapter: adapter}
	first.Adapters["pull_request"] = adapter
	r, err := first.deliver()
	want(t, err, ErrUnknown)
	if r.Receipts[1].Status != "unknown" || r.Receipts[2].Status != "pending" || pushes != 1 || creates != 0 {
		t.Fatal(r)
	}
	checkBlocked()
	restart := func() {
		first.Service = Service{StateDir: f.StateDir, Adapters: ChainAdapters(f.profile)}
		first.Adapters["branch"] = adapter
		first.Adapters["pull_request"] = adapter
		g = f.gate(t)
	}
	restart()
	rec := func() Record {
		t.Helper()
		r, err := first.Reconcile(t.Context(), first.profile, first.order, "ops")
		must(t, err)
		return r
	}
	r = rec()
	if r.Receipts[1].Status != "confirmed" || r.Receipts[2].Status != "pending" || creates != 0 {
		t.Fatal("read-only reconciliation created PR")
	}
	checkBlocked()
	first.Adapters["pull_request"] = &lost{Adapter: adapter}
	_, err = first.deliver()
	want(t, err, ErrUnknown)
	checkBlocked()
	restart()
	must(t, os.Remove(first.path))
	one := rec()
	if pushes != 1 || creates != 1 || one.Receipts[2].Kind != "pull_request" || one.Receipts[2].Status != "confirmed" {
		t.Fatal(one)
	}
	checkFinal := func(task fixture, r Record) {
		t.Helper()
		r.Receipts[2].Kind = "pr"
		task.checkGate(t, g, r)
		r.Receipts[2].Kind = "pull_request"
	}
	checkFinal(first, one)
	_, base, err := g.NextBase(t.Context(), "site", root)
	must(t, err)
	if base != published {
		t.Fatal("unconfirmed base")
	}
	second := chainCandidate(t, f, base, "run2")
	second.Adapters = first.Adapters
	second.accept(t)
	two, err := second.deliver()
	must(t, err)
	if pushes != 2 || creates != 1 || two.Decision.Proof.BaseCommit != one.Decision.Proof.Commit {
		t.Fatal("wrong second commit")
	}
	checkFinal(second, two)
	checkFinal(first, one)
	if !equal(rec(), one) {
		t.Fatal("historical PR reinterpreted at new head")
	}

	original, err := os.ReadFile(first.journal())
	must(t, err)
	for _, i := range []int{1, 2} {
		var records map[string]Record
		must(t, json.Unmarshal(original, &records))
		records["run2"].Receipts[i].Evidence = one.Receipts[i].Evidence
		raw, err := json.Marshal(records)
		must(t, err)
		must(t, os.WriteFile(first.journal(), raw, 0600))
		_, _, err = g.NextBase(t.Context(), "site", root)
		want(t, err, ErrConflict)
	}
}

func TestRemoteChainRejectsInvalidDestinations(t *testing.T) {
	f, _ := remoteFixture(t)
	for _, change := range []func([]Step){
		func(s []Step) { s[2].Ref = "forge/other" },
		func(s []Step) { s[1].Ref = "forge/other" },
		func(s []Step) { s[1].Target += "/outside" },
		func(s []Step) { s[2].Target += "/outside" },
		func(s []Step) { s[1], s[2] = s[2], s[1] },
		func(s []Step) { s[1].Ref = "main"; s[2].Ref = "main" },
		func(s []Step) { s[1].Ref = "forge/../main"; s[2].Ref = s[1].Ref },
		func(s []Step) { s[1].Ref = "forge/{attempt}"; s[2].Ref = s[1].Ref },
	} {
		p := f.profile.clone()
		change(p.Steps)
		_, err := NewGate(f.StateDir, p)
		want(t, err, ErrDenied)
	}
	missing := f.profile.clone()
	missing.Steps = missing.Steps[:2]
	if _, err := NewGate(f.StateDir, missing); err == nil {
		t.Fatal("missing PR")
	}
	if _, ok := ChainAdapters(f.profile)["branch"].(remoteGit); !ok {
		t.Fatal("no remote adapter")
	}
	r := Request{Step: f.profile.Steps[2], Proof: &PatchProof{Commit: strings.Repeat("a", 40)}, verified: &verifiedTree{}}
	for _, evidence := range []string{"https://example.org/o/r/pull/1 " + r.Proof.Commit, "https://github.com/o/r/pull/1 " + strings.Repeat("b", 40), ""} {
		a := remoteGit{func(context.Context, string, string, string, string, string, string, bool) (string, error) {
			if evidence == "" {
				return "", errors.Join(gitremote.ErrConflict, errors.New("changed"))
			}
			return evidence, nil
		}}
		_, err := a.Inspect(t.Context(), r)
		want(t, err, ErrConflict)
	}
}

func TestRejectedPRReadback(t *testing.T) {
	for _, mode := range []string{"absent", "observed", "unavailable", "lost"} {
		t.Run(mode, func(t *testing.T) {
			f, _ := remoteFixture(t)
			run := chainCandidate(t, f, f.profile.Chain.BaseCommit, "run1")
			run.accept(t)
			writes := 0
			adapter := remoteGit{func(_ context.Context, action, project, repo, head, parent, commit string, apply bool) (string, error) {
				if action == "branch" {
					return "refs/heads/" + head + " " + commit, nil
				}
				if apply {
					writes++
					if mode == "lost" {
						return "", context.DeadlineExceeded
					}
					return "", gitremote.ErrPRRejected
				}
				if writes == 1 {
					switch mode {
					case "observed":
						return "https://github.com/test/project/pull/42 " + commit, nil
					case "unavailable":
						return "", context.DeadlineExceeded
					}
				}
				return "", nil
			}}
			run.Adapters["branch"], run.Adapters["pull_request"] = adapter, adapter
			r, err := run.deliver()
			switch mode {
			case "absent":
				want(t, err, ErrConflict)
				if r.Receipts[2].Status != "failed" || !strings.Contains(r.Receipts[2].Evidence, "422") {
					t.Fatal(r)
				}
			case "observed":
				must(t, err)
				if r.Receipts[2].Status != "confirmed" {
					t.Fatal(r)
				}
			default:
				want(t, err, ErrUnknown)
				if r.Receipts[2].Status != "unknown" {
					t.Fatal(r)
				}
			}
			if r.Receipts[1].Status != "confirmed" {
				t.Fatal("lost branch proof")
			}
			_, _ = run.deliver()
			if writes != 1 {
				t.Fatal("replayed create")
			}
		})
	}
}

// Exercise the real publication guard with a registered destination and
// no access policy. This must stop locally before any network request.
func refusedPublication(t *testing.T, step string) error {
	t.Helper()
	t.Setenv("FS_GITHUB_POLICY", "")
	b := gitremote.Binding{Project: "site", AccessID: "selected", Repository: "https://github.com/acme/demo.git", Base: "main", Head: "forge/issue-5", Initial: strings.Repeat("a", 40)}
	dir := filepath.Join(t.TempDir(), b.Project)
	must(t, os.Mkdir(dir, 0700))
	profile := map[string]string{"projectId": b.Project, "accessId": b.AccessID, "repository": b.Repository, "branch": b.Base, "remoteBranch": b.Head, "commit": b.Initial}
	for name, value := range map[string]any{"github.json": b, "receipt.json": map[string]any{"Profile": profile}} {
		raw, err := json.Marshal(value)
		must(t, err)
		must(t, os.WriteFile(filepath.Join(dir, name), raw, 0600))
	}
	must(t, os.WriteFile(filepath.Join(dir, "READY"), []byte("v1\n"), 0600))
	_, err := gitremote.Run(t.Context(), step, b.Project, filepath.Join(dir, "work.git"), b.Head, b.Initial, strings.Repeat("b", 40), true)
	if !gitremote.NotSent(err) {
		t.Fatal("missing preflight refusal", err)
	}
	return err
}

// A token request and the publication it was meant to authorize are different
// effects. Only the adapter executing this very call can prove no publication
// was attempted. A prior unknown must never be downgraded by a later read.
func TestRemotePreSendFailure(t *testing.T) {
	for _, step := range []string{"branch", "pull_request"} {
		for _, before := range []bool{true, false} {
			name := "lost"
			if before {
				name = "not-sent"
			}
			t.Run(step+"/"+name, func(t *testing.T) {
				f, g := remoteFixture(t)
				run := chainCandidate(t, f, f.profile.Chain.BaseCommit, "run1")
				run.accept(t)
				attempts, writes := 0, 0
				refused := refusedPublication(t, step)
				adapter := remoteGit{func(_ context.Context, action, project, repo, head, parent, commit string, apply bool) (string, error) {
					if action == step {
						if apply {
							attempts++
							if attempts == 1 {
								if before {
									return "", refused
								}
								return "", gitremote.ErrAppTokenUnknown
							}
							writes++
						}
						if writes == 0 {
							return "", nil
						}
					}
					if action == "branch" {
						return "refs/heads/" + head + " " + commit, nil
					}
					return "https://github.com/test/project/pull/42 " + commit, nil
				}}

				run.Adapters["branch"], run.Adapters["pull_request"] = adapter, adapter
				r, err := run.deliver()
				i := 1
				if step == "pull_request" {
					i = 2
				}
				expected := "unknown"
				if before {
					expected = "pending"
					want(t, err, refused)
				} else {
					want(t, err, ErrUnknown)
				}
				if r.Receipts[i].Status != expected || attempts != 1 || writes != 0 {
					t.Fatal(r)
				}
				for _, rec := range r.Receipts[:i] {
					if rec.Status != "confirmed" {
						t.Fatal("lost confirmed prefix")
					}
				}
				run.checkGate(t, g, Record{})
				run.Service = Service{StateDir: f.StateDir, Adapters: ChainAdapters(f.profile)}
				run.Adapters["branch"], run.Adapters["pull_request"] = adapter, adapter
				// Reconcile cannot publish, even if authorization has since recovered.
				rr, err := run.Reconcile(t.Context(), run.profile, run.order, "ops")
				if before {
					must(t, err)
				} else {
					want(t, err, ErrUnknown)
				}
				if !equal(r.Receipts, rr.Receipts) || attempts != 1 {
					t.Fatal("readback changed publication")
				}
				rr, err = run.deliver()
				if before {
					must(t, err)
					if attempts != 2 || writes != 1 || rr.Receipts[i].Status != "confirmed" || r.Receipts[i].OperationID != rr.Receipts[i].OperationID {
						t.Fatal(rr)
					}
				} else {
					want(t, err, ErrUnknown)
					if !equal(r.Receipts, rr.Receipts) || attempts != 1 {
						t.Fatal("replayed uncertain write")
					}
				}
			})
		}
	}
}
