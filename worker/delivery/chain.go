package delivery

import (
	"context"
	"fmt"
	"strings"
)

// ChainPolicy pins the first commit in one local branch's publication history.
type ChainPolicy struct {
	BaseCommit string `json:"baseCommit"`
}

// Only the trusted Worker or recovery from a matching decision supplies these
// values. They are never decoded from an operator's JSON profile.
type verifiedTree struct {
	attempt, base, tree string
}

func validOID(oid string) bool {
	return fullOID.MatchString(oid) && strings.Trim(oid, "0") != ""
}

func (p Profile) validChain(allowTemplate bool) bool {
	if p.Patch != nil || (len(p.Steps) != 1 && len(p.Steps) != 3) || !validOID(p.Chain.BaseCommit) {
		return false
	}
	s := p.Steps[0]
	if s.Kind != "merge" || !localTarget(s.Target) || !s.validDestination(false) ||
		s.Ref == "" || len(s.Ref) > 200 || !validAttemptRef(s.Ref) || strings.Contains(s.Ref, "@{") {
		return false
	}
	if len(p.Steps) == 3 {
		branch, pr := p.Steps[1], p.Steps[2]
		if branch.Kind != "branch" || pr.Kind != "pull_request" || branch.Target != s.Target || pr.Target != s.Target ||
			branch.Ref != pr.Ref || !validAttemptRef(branch.Ref) || len(branch.Ref) > 200 || !branch.validDestination(false) ||
			!strings.HasPrefix(branch.Ref, "forge/") || strings.Contains(branch.Ref, "@{") {
			return false
		}
	}
	v := p.verified
	if v == nil {
		return allowTemplate
	}
	return id.MatchString(v.attempt) && validOID(v.base) && validOID(v.tree) &&
		len(v.base) == len(p.Chain.BaseCommit) && len(v.tree) == len(v.base)
}

// ForVerified binds an in-memory plan to the independently verified Git tree.
// A normal, non-chain profile retains its existing ForAttempt behavior.
func (p Profile) ForVerified(attempt, base, tree string) (Profile, error) {
	if p.Chain == nil {
		return p.ForAttempt(attempt)
	}
	p.verified = &verifiedTree{attempt, base, tree}
	if !p.valid(false) {
		return Profile{}, ErrDenied
	}
	return p.clone(), nil
}

func (p Profile) planForRecord(attempt string, r Record) (Profile, error) {
	proof := r.Decision.Proof
	if proof == nil || !validOID(proof.Commit) || len(proof.Commit) != len(p.Chain.BaseCommit) {
		return Profile{}, ErrConflict
	}
	return p.ForVerified(attempt, proof.BaseCommit, proof.Tree)
}

func (p Profile) patchCheck() string {
	if p.Chain != nil {
		return "git-chain-v1"
	}
	return "git-patch-v1"
}

func (p Profile) matchesProof(proof *PatchProof) bool {
	if p.verified != nil {
		return proof.BaseCommit == p.verified.base && proof.Tree == p.verified.tree
	}
	return p.Patch != nil && proof.BaseCommit == p.Patch.BaseCommit
}

// ChainEnabled reports whether the next attempt must use the confirmed tip.
func (g *Gate) ChainEnabled() bool { return g != nil && g.profile.Chain != nil }

// NextBase verifies the complete journal and the actual bare branch. It never
// infers permission to start new work from an unconfirmed Git write.
func (g *Gate) NextBase(ctx context.Context, projectID, initialCommit string) (repo, base string, err error) {
	return g.chainBase(ctx, projectID, initialCommit, "")
}

// CurrentBase revalidates the original base of an active attempt. Only this
// attempt may have an unfinished journal entry. Never use it to start new work.
func (g *Gate) CurrentBase(ctx context.Context, projectID, initialCommit, attempt string) (repo, base string, err error) {
	if g.ChainEnabled() && !id.MatchString(attempt) {
		return "", "", ErrDenied
	}
	return g.chainBase(ctx, projectID, initialCommit, attempt)
}

func (g *Gate) chainBase(ctx context.Context, projectID, initialCommit, attempt string) (repo, base string, err error) {
	if !g.ChainEnabled() {
		return "", "", nil
	}
	if projectID != g.profile.ProjectID || initialCommit != g.profile.Chain.BaseCommit {
		return "", "", ErrDenied
	}
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	records, err := g.readJournal(ctx, attempt)
	if err != nil {
		return "", "", err
	}
	tip, err := g.verifyChain(ctx, records, attempt)
	if err != nil {
		return "", "", err
	}
	if r, ok := records[attempt]; ok && r.Decision.Proof.Commit == tip {
		// During a lost reply Git can already contain this attempt's commit.
		// Its own input remains the parent, never the unconfirmed result.
		tip = r.Decision.Proof.BaseCommit
	}
	return g.profile.Steps[0].Target, tip, nil
}

type chainLink struct {
	proof PatchProof
	sha   string
}

// Only the caller handling the current order may encounter its own unfinished
// last step. All preceding links must be confirmed, with no gaps or forks.
func (g *Gate) verifyChain(ctx context.Context, records map[string]Record, current string) (string, error) {
	p := g.profile
	step := p.Steps[0]
	links := make(map[string]chainLink, len(records))
	var pending *chainLink
	var mayHaveMerged, merged bool
	for key, r := range records {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		o := r.Decision.Order
		plan, err := p.planForRecord(key, r)
		if err != nil || !id.MatchString(o.TaskID) {
			return "", ErrConflict
		}
		n, err := r.confirmations(plan, o.TaskID, key, o.SHA256)
		if err != nil {
			return "", err
		}
		if r.Closure != nil {
			if key == current {
				return "", ErrDenied
			}
			continue
		}
		link := chainLink{*r.Decision.Proof, o.SHA256}
		if n > 0 && r.Receipts[0].Evidence != link.proof.evidence("refs/heads/"+step.Ref, link.sha) {
			return "", ErrConflict
		}
		for i := 1; i < n; i++ {
			if !validRemoteEvidence(p.Steps[i], link.proof.Commit, r.Receipts[i].Evidence) {
				return "", ErrConflict
			}
		}
		if n < len(p.Steps) {
			if key != current {
				return "", ErrUnknown
			}
			pending = &link
			merged = n > 0
			mayHaveMerged = merged || r.Delivery != nil && r.Receipts[0].Status == "unknown"
			continue
		}
		if _, fork := links[link.proof.BaseCommit]; fork {
			return "", ErrConflict
		}
		links[link.proof.BaseCommit] = link
	}
	tip := p.Chain.BaseCommit
	ordered := make([]chainLink, 0, len(links))
	for len(links) > 0 {
		link, ok := links[tip]
		if !ok {
			return "", ErrConflict
		}
		delete(links, tip)
		ordered = append(ordered, link)
		tip = link.proof.Commit
	}
	repo, _, head, err := branchHead(ctx, step)
	if err != nil {
		return "", err
	}
	if pending != nil {
		if pending.proof.BaseCommit != tip || merged && head != pending.proof.Commit {
			return "", ErrConflict
		}
		if mayHaveMerged && head == pending.proof.Commit {
			ordered = append(ordered, *pending)
			tip = head
		}
	}
	if head != tip {
		return "", ErrConflict
	}
	if err := verifyObjects(ctx, repo, p.Chain.BaseCommit, ordered); err != nil {
		return "", err
	}
	return tip, nil
}

// Batch plumbing keeps the number of Git processes independent of history
// length. Compare raw commits, including their sole parent, tree and package.
// Request each tree separately so a dangling tree ID cannot count as proof.
func verifyObjects(ctx context.Context, repo repository, initial string, links []chainLink) error {
	var types, commits, expected strings.Builder
	fmt.Fprintf(&types, "%s\n%s^{tree}\n", initial, initial)
	for _, link := range links {
		p := link.proof
		body := patchCommit(p.Tree, p.BaseCommit, link.sha)
		fmt.Fprintln(&types, p.Tree)
		fmt.Fprintln(&commits, p.Commit)
		fmt.Fprintf(&expected, "%s commit %d\n%s\n", p.Commit, len(body), body)
	}
	got, err := repo.git(ctx, []byte(types.String()), "cat-file", "--batch-check=%(objecttype)")
	if err != nil {
		return err
	}
	if got != "commit\n"+strings.Repeat("tree\n", len(links)+1) {
		return ErrConflict
	}
	if len(links) != 0 {
		got, err = repo.git(ctx, []byte(commits.String()), "cat-file", "--batch")
		if err != nil {
			return err
		}
		if got != expected.String() {
			return ErrConflict
		}
	}
	return nil
}
