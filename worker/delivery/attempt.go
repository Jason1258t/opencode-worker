package delivery

import (
	"maps"
	"path/filepath"
	"slices"
	"strings"
)

const attemptToken = "{attempt}"

func (p Profile) clone() Profile {
	p.Steps = slices.Clone(p.Steps)
	if p.Chain != nil {
		chain := *p.Chain
		p.Chain = &chain
	}
	if patch := p.Patch; patch != nil {
		p.Patch = &PatchPolicy{BaseCommit: patch.BaseCommit, Files: maps.Clone(patch.Files)}
	}
	return p
}

func localTarget(target string) bool {
	return filepath.IsAbs(target) && filepath.Clean(target) == target && target != "/" && !strings.ContainsRune(target, 0)
}

// Only the last directory name or a local artifact ref may vary. In particular
// the template cannot choose a repository, a merge branch or a remote endpoint.
func (s Step) validDestination(allowTemplates bool) bool {
	inTarget := strings.Contains(s.Target, attemptToken)
	inRef := strings.Contains(s.Ref, attemptToken)
	if !inTarget && !inRef {
		return true
	}
	if !allowTemplates || !localTarget(s.Target) || strings.ContainsRune(s.Target, '\\') {
		return false
	}
	switch s.Kind {
	case "branch", "release":
		return !inTarget && validAttemptRef(s.Ref) && unambiguousTemplate(s.Ref)
	case "deploy":
		return !inRef && !strings.Contains(filepath.Dir(s.Target), attemptToken) && unambiguousTemplate(filepath.Base(s.Target))
	default:
		return false
	}
}

// Nested braces could produce another placeholder after substitution.
func unambiguousTemplate(value string) bool {
	return !strings.ContainsAny(strings.ReplaceAll(value, attemptToken, ""), "{}")
}

// Reject unsafe components before handing the expanded profile to the caller.
// The Git adapter also runs check-ref-format against the actual repository.
func validAttemptRef(ref string) bool {
	if strings.HasPrefix(ref, "-") || strings.HasSuffix(ref, ".") || strings.Contains(ref, "..") || strings.ContainsAny(ref, " ~^:?*[\\") {
		return false
	}
	for _, c := range ref {
		if c < 32 || c == 127 {
			return false
		}
	}
	for part := range strings.SplitSeq(ref, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".lock") {
			return false
		}
	}
	return true
}

// ForAttempt returns an independent, concrete plan without accessing the
// filesystem. Pass this same plan to Review, Deliver and Reconcile.
func (p Profile) ForAttempt(attempt string) (Profile, error) {
	if p.Chain != nil || !id.MatchString(attempt) || !p.valid(true) {
		return Profile{}, ErrDenied
	}
	p = p.clone()
	for i := range p.Steps {
		step := &p.Steps[i]
		if strings.Contains(step.Ref, attemptToken) {
			step.Ref = strings.ReplaceAll(step.Ref, attemptToken, attempt)
			if len(step.Ref) > 200 || !validAttemptRef(step.Ref) {
				return Profile{}, ErrDenied
			}
		}
		step.Target = strings.ReplaceAll(step.Target, attemptToken, attempt)
	}
	return p, nil
}
