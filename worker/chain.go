package worker

import (
	"context"
	"path/filepath"
	"reflect"
	"regexp"
	"time"

	"forge.local/worker/internal/runner"
)

// The gate owns the branch and its confirmed history. A repository's default
// HEAD may name an unrelated branch, so only NextBase selects the revision.
type chainSource interface {
	NextBase(context.Context, string, string) (string, string, error)
}

type currentBaseSource interface {
	CurrentBase(context.Context, string, string, string) (string, string, error)
}

func chainEnabled(gate DeliveryGate) bool {
	mode, ok := gate.(interface{ ChainEnabled() bool })
	return ok && mode.ChainEnabled()
}

var gitOID = regexp.MustCompile("^[0-9a-f]{40}$")

// Resolve a private copy without changing the configured profile or its ID.
func chainProfile(ctx context.Context, gate DeliveryGate, original runner.Profile, pendingAttempt string) (runner.Profile, bool) {
	source, ok := gate.(chainSource)
	if !ok || !chainEnabled(gate) {
		return runner.Profile{}, false
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	// A pending read may encounter this very attempt's open review. A new
	// launch must always reject outstanding reviews, including its own.
	var repo, commit string
	var err error
	if current, ok := gate.(currentBaseSource); pendingAttempt != "" && ok {
		repo, commit, err = current.CurrentBase(ctx, original.ProjectID, original.Commit, pendingAttempt)
	} else {
		repo, commit, err = source.NextBase(ctx, original.ProjectID, original.Commit)
	}
	if err != nil || ctx.Err() != nil || !filepath.IsAbs(repo) || !gitOID.MatchString(commit) {
		return runner.Profile{}, false
	}
	repo, err = filepath.EvalSymlinks(repo)
	if err != nil {
		return runner.Profile{}, false
	}
	original.Repository, original.Commit = repo, commit
	return original, true
}

// A lost session reply must not silently rebase an already registered
// attempt on a different tip.
func (a *attempt) executionProfile(ctx context.Context, w *Worker) (runner.Profile, bool) {
	p := *w.supervisor.contractor
	g := a.Git
	if !g.Chain {
		return p, !chainEnabled(w.ports.Delivery) && g.matchesBase(p.Commit)
	}
	next, ok := chainProfile(ctx, w.ports.Delivery, p, "")
	if !ok || !a.sameProfile(w) {
		return runner.Profile{}, false
	}
	if g.BaseID == "" {
		return next, g.Commit == "" && g.Fence == ""
	}
	return next, g.Commit == next.Commit && g.BaseID == next.Digest()
}

func (g *gitJob) matchesBase(initial string) bool {
	if !g.Chain {
		return g.BaseID == "" && g.Commit == initial
	}
	return g.BaseID != "" && gitOID.MatchString(g.Commit)
}

// After publication the branch may legitimately have advanced. Verify the
// pinned base and tree against the original report, not the next task's base.
func (a attempt) matchesPreliminary(ctx context.Context, w *Worker) bool {
	g := *a.Git
	report, err := w.ports.Reports.Get(ctx, a.Claim.ProjectID, g.PreliminaryID)
	if err != nil {
		return false
	}
	g.Receipts = nil
	a.Git = &g
	a.Outcome.ReportID = g.PreliminaryID
	return reflect.DeepEqual(report, a.gitReport())
}
