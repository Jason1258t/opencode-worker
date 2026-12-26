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

const chainReadBudget = 3 * time.Second

var gitOID = regexp.MustCompile("^[0-9a-f]{40}$")

// Resolve a private copy without changing the configured profile or its ID.
func chainProfile(ctx context.Context, gate DeliveryGate, original runner.Profile, pendingAttempt string) (runner.Profile, bool) {
	p, err := readChainProfile(ctx, gate, original, pendingAttempt)
	return p, err == nil
}

func readChainProfile(ctx context.Context, gate DeliveryGate, original runner.Profile, pendingAttempt string) (runner.Profile, error) {
	source, ok := gate.(chainSource)
	if !ok || !chainEnabled(gate) {
		return runner.Profile{}, ErrForbidden
	}
	ctx, cancel := context.WithTimeout(ctx, chainReadBudget)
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
	if err != nil {
		return runner.Profile{}, err
	}
	if err = ctx.Err(); err != nil {
		return runner.Profile{}, err
	}
	if !filepath.IsAbs(repo) || !gitOID.MatchString(commit) {
		return runner.Profile{}, ErrForbidden
	}
	repo, err = filepath.EvalSymlinks(repo)
	if err != nil {
		return runner.Profile{}, ErrForbidden
	}
	original.Repository, original.Commit = repo, commit
	return original, nil
}

// A lost session reply must not silently rebase an already registered
// attempt on a different tip.
func (a *attempt) executionProfile(ctx context.Context, binding projectBinding) (runner.Profile, error) {
	p := *binding.contractor
	g := a.Git
	if !g.Chain {
		if chainEnabled(binding.gate) || !g.matchesBase(p.Commit) {
			return runner.Profile{}, ErrForbidden
		}
		return p, nil
	}
	next, err := readChainProfile(ctx, binding.gate, p, "")
	if err != nil {
		return runner.Profile{}, err
	}
	if g.BaseID == "" {
		if g.Commit != "" || g.Fence != "" {
			return runner.Profile{}, ErrForbidden
		}
	} else if g.Fence == "" || g.Commit != next.Commit || g.BaseID != next.Digest() {
		return runner.Profile{}, ErrForbidden
	}
	return next, nil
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
