package worker

import (
	"context"
	"path/filepath"

	"forge.local/worker/internal/runner"
)

// projectBinding is private to one admission or reconciliation. Never replace
// the primary Contractor or mutate the shared delivery port while jobs run.
type projectBinding struct {
	contractor *runner.Profile
	gate       DeliveryGate
}

func (w *Worker) project(ctx context.Context, id string) (projectBinding, bool) {
	s := &w.supervisor
	b := projectBinding{s.contractor, w.ports.Delivery}
	if b.contractor == nil || b.contractor.ProjectID != id {
		if s.projectsDir == "" {
			return projectBinding{}, b.contractor == nil && s.enabled // legacy demo
		}
		profile, err := w.cfg.Project(s.projectsDir, id)
		if err != nil {
			return projectBinding{}, false
		}
		b = projectBinding{profile.Contractor, profile.Delivery}
	}
	// The remote Catalog has no machine-local paths. For a local catalog
	// also require the exact checkout registered by the project owner.
	if local, ok := w.ports.Tasks.(interface {
		ProjectRoot(context.Context, string) (string, error)
	}); ok {
		root, err := local.ProjectRoot(ctx, id)
		if err != nil || !b.matchesRoot(root, b.contractor != s.contractor) {
			return projectBinding{}, false
		}
	}
	return b, true
}

func (b projectBinding) matchesRoot(root string, dynamic bool) bool {
	actual, err := filepath.EvalSymlinks(root)
	return err == nil && actual == b.contractor.Repository && (!dynamic || actual == root)
}

func (b projectBinding) matches(a *attempt) bool {
	g := a.Git
	if g == nil || b.contractor == nil || b.contractor.ProjectID != a.Claim.ProjectID || b.contractor.Digest() != g.ProfileID {
		return false
	}
	if b.gate == nil {
		return g.DeliveryID == "" && !g.Chain
	}
	return g.DeliveryID != "" && b.gate.Identity() == g.DeliveryID && chainEnabled(b.gate) == g.Chain
}

func (a *attempt) binding(ctx context.Context, w *Worker) (projectBinding, bool) {
	b, ok := w.project(ctx, a.Claim.ProjectID)
	return b, ok && b.matches(a)
}
