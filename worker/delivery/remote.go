package delivery

import (
	"context"
	"errors"
	"regexp"
	"strings"

	"forge.local/worker/gitremote"
)

// A remote chain advances work locally, pushes the same commit, then
// confirms the PR for that head. Neither destination comes from the order.
func (p Profile) RemoteChain() bool {
	return p.Chain != nil && len(p.Steps) == 3 && p.valid(true)
}

// ChainAdapters enables network writes only on the dispatcher's approved
// remote plan. Legacy branch steps still store a local artifact.
func ChainAdapters(p Profile) map[string]Adapter {
	adapters := LocalAdapters()
	if p.RemoteChain() {
		remote := remoteGit{gitremote.Run}
		adapters["branch"], adapters["pull_request"] = remote, remote
	}
	return adapters
}

type remoteGit struct {
	run func(context.Context, string, string, string, string, string, string, bool) (string, error)
}

var errPRRejected = errors.New("GitHub rejected pull request creation (HTTP 422)")

var githubPR = regexp.MustCompile(`^https://github\.com/[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+/pull/[1-9][0-9]*$`)

func validRemoteEvidence(s Step, commit, evidence string) bool {
	if s.Kind == "branch" {
		return evidence == "refs/heads/"+s.Ref+" "+commit
	}
	url, ok := strings.CutSuffix(evidence, " "+commit)
	return ok && s.Kind == "pull_request" && githubPR.MatchString(url) && !strings.Contains(url, "/../") && !strings.Contains(url, "/./")
}

func (a remoteGit) call(ctx context.Context, r Request, apply bool) (string, error) {
	if r.verified == nil || r.Proof == nil || r.verified.base != r.Proof.BaseCommit ||
		r.verified.tree != r.Proof.Tree || !validOID(r.Proof.Commit) ||
		(r.Kind != "branch" && r.Kind != "pull_request") {
		return "", ErrDenied
	}
	evidence, err := a.run(ctx, r.Kind, r.ProjectID, r.Target, r.Ref, r.Proof.BaseCommit, r.Proof.Commit, apply)
	if apply && r.Kind == "pull_request" && errors.Is(err, gitremote.ErrPRRejected) {
		return "", errPRRejected
	}
	if errors.Is(err, gitremote.ErrConflict) {
		return "", ErrConflict
	}
	if err != nil {
		return "", err
	}
	if evidence != "" && !validRemoteEvidence(r.Step, r.Proof.Commit, evidence) {
		return "", ErrConflict
	}
	return evidence, nil
}

func (a remoteGit) Inspect(ctx context.Context, r Request) (string, error) {
	return a.call(ctx, r, false)
}

func (a remoteGit) Apply(ctx context.Context, r Request, data []byte) error {
	if sum(data) != r.SHA256 {
		return ErrDigest
	}
	_, err := a.call(ctx, r, true)
	return err
}

// A token issuance may still be unknown, even when publication was not
// attempted. Its independent barrier remains with the GitHub App adapter.
func (remoteGit) notSent(err error) bool { return gitremote.NotSent(err) }
