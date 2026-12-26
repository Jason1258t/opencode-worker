package delivery

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	st "forge.local/contracts/storage/v1"
)

// Gate reads local delivery confirmations. Only Service owns journal mutations.
type Gate struct {
	dir      string
	profile  Profile
	identity string
}

// NewGate pins a private copy of the trusted local plan. The journal need not
// exist yet. No directory, lock file or destination is created.
func NewGate(stateDir string, profile Profile) (*Gate, error) {
	dir := filepath.Clean(stateDir)
	if dir == "/" || !filepath.IsAbs(stateDir) || strings.ContainsRune(stateDir, 0) || !profile.valid(true) {
		return nil, ErrDenied
	}
	adapters := ChainAdapters(profile)
	for _, step := range profile.Steps {
		if adapters[step.Kind] == nil || step.Kind == "merge" && profile.Patch == nil && profile.Chain == nil {
			return nil, ErrUnsupported
		}
		if !localTarget(step.Target) {
			return nil, ErrDenied
		}
	}
	profile = profile.clone()
	identity := sum([]byte("delivery-v1\x00" + dir + "\x00" + profile.fingerprint()))
	return &Gate{dir: dir, profile: profile, identity: identity}, nil
}

// Identity binds the absolute journal directory and the entire plan.
func (g *Gate) Identity() string { return g.identity }

// Check returns all receipts in plan order or nil while delivery is incomplete.
// A lost reply must be reconciled by Service, even if a destination is visible.
func (g *Gate) Check(ctx context.Context, project, task, attempt, sha string) ([]st.Receipt, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if g.identity == "" || project != g.profile.ProjectID || !id.MatchString(task) || !digest.MatchString(sha) {
		return nil, ErrDenied
	}
	p := g.profile
	if p.Chain == nil {
		var err error
		p, err = p.ForAttempt(attempt)
		if err != nil {
			return nil, err
		}
	} else if !id.MatchString(attempt) {
		return nil, ErrDenied
	}
	records, err := g.readJournal(ctx, attempt)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	r, found := records[attempt]
	if err != nil || !found {
		return nil, err
	}
	if p.Chain != nil {
		p, err = p.planForRecord(attempt, r)
		if err != nil {
			return nil, err
		}
	}
	n, err := r.confirmations(p, task, attempt, sha)
	if err == nil && r.Closure != nil {
		return nil, ErrDenied
	}
	if err != nil || n == 0 {
		return nil, err
	}
	if p.Chain != nil {
		if n < len(p.Steps) {
			// A confirmed local merge is not a remote delivery.
			return nil, nil
		}
		if _, err := g.verifyChain(ctx, records, ""); err != nil {
			return nil, err
		}
		if p.RemoteChain() {
			// The panel contract uses "pr". Journal actions retain the full
			// name for operation ID verification during recovery.
			r.Receipts[2].Kind = "pr"
		}
		return r.Receipts, nil
	}
	local := LocalAdapters()
	for i, step := range p.Steps[:n] {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		req := Request{Step: step, OperationID: r.Receipts[i].OperationID, ProjectID: project, SHA256: sha}
		if step.Kind == "merge" {
			req.Patch, req.Proof = p.Patch, r.Decision.Proof
		}
		evidence, err := local[step.Kind].Inspect(ctx, req)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err != nil {
			return nil, err
		}
		if evidence != r.Receipts[i].Evidence {
			return nil, ErrConflict
		}
	}
	if n != len(p.Steps) {
		return nil, nil
	}
	return r.Receipts, nil
}

func (r Record) confirmations(p Profile, task, attempt, sha string) (int, error) {
	if err := r.validateReview(p, task, attempt, sha); err != nil {
		return 0, err
	}
	if r.Closure != nil && (p.Chain == nil || r.Delivery != nil || !r.Closure.valid(r.Decision)) {
		return 0, ErrConflict
	}
	o := r.Delivery
	if o == nil {
		if len(r.Receipts) != 0 {
			return 0, ErrConflict
		}
		return 0, nil
	}
	if !o.authorizedPlan(p, p.Publisher) || o.AcceptanceID != attempt || o.SHA256 != sha || !r.Decision.At.Before(o.ExpiresAt) {
		return 0, ErrDenied
	}
	return r.confirmedPrefix(p)
}

// Service publishes complete snapshots by rename. Reading a single descriptor
// avoids waiting for the writer's flock (which may span an external action).
func (g *Gate) readJournal(ctx context.Context, attempt string) (map[string]Record, error) {
	if err := directory(g.dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	path := filepath.Join(g.dir, sum([]byte(g.profile.ProjectID))+".json")
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, ErrConflict
	}
	// Check cancellation between records and retain history only for chains.
	// Review and delivery IDs share a single namespace within each project.
	dec := json.NewDecoder(f)
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return nil, ErrConflict
	}
	result := make(map[string]Record)
	seen := make(map[string]bool)
	for dec.More() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		tok, err := dec.Token()
		key, ok := tok.(string)
		if err != nil || !ok || seen[key] {
			return nil, ErrConflict
		}
		seen[key] = true
		var raw json.RawMessage
		var r Record
		if dec.Decode(&raw) != nil || json.Unmarshal(raw, &r) != nil || r.Decision.Order.ID != key || r.Decision.Order.ProjectID != g.profile.ProjectID {
			return nil, ErrConflict
		}
		if o := r.Delivery; o != nil {
			if seen[o.ID] || o.ID == attempt {
				return nil, ErrConflict
			}
			seen[o.ID] = true
		}
		if key == attempt || g.ChainEnabled() {
			// Reject duplicate or ignored fields in the writer's JSON record.
			if !equal(raw, r) {
				return nil, ErrConflict
			}
			result[key] = r
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') || dec.Decode(new(any)) != io.EOF {
		return nil, ErrConflict
	}
	return result, nil
}

func (r Record) validateReview(p Profile, task, attempt, sha string) error {
	d := r.Decision
	o := d.Order
	if !d.Accepted || !o.authorized(p, p.Reviewer, p.Reviewer) || o.ID != attempt || o.AttemptID != attempt || o.TaskID != task || o.SHA256 != sha {
		return ErrDenied
	}
	if d.ProfileSHA256 != p.fingerprint() || !slices.Equal(r.Steps, p.Steps) ||
		d.At.IsZero() || !d.At.Before(o.ExpiresAt) || strings.TrimSpace(d.Reason) == "" || len(d.Reason) > 512 {
		return ErrConflict
	}
	if p.Patch == nil && p.Chain == nil {
		if d.Check != "sha256-v1" || d.Proof != nil {
			return ErrConflict
		}
	} else if d.Check != p.patchCheck() || d.Proof == nil || !p.matchesProof(d.Proof) ||
		!fullOID.MatchString(d.Proof.Tree) || !fullOID.MatchString(d.Proof.Commit) {
		return ErrConflict
	}
	return nil
}

// Service commits a confirmed prefix, at most one unknown, then pending steps.
func (r Record) confirmedPrefix(p Profile) (int, error) {
	if len(r.Receipts) != len(p.Steps) {
		return 0, ErrConflict
	}
	n := 0
	for i, rec := range r.Receipts {
		kind := p.Steps[i].Kind
		if rec.Kind != kind || rec.OperationID != r.Delivery.operationID(kind) {
			return 0, ErrConflict
		}
		switch rec.Status {
		case "confirmed":
			if i != n || rec.Evidence == "" || len(rec.Evidence) > 512 {
				return 0, ErrConflict
			}
			n++
		case "pending", "unknown":
			if rec.Evidence != "" || rec.Status == "unknown" && i != n {
				return 0, ErrConflict
			}
		default:
			return 0, ErrConflict
		}
	}
	return n, nil
}

// HasAttempt reports any review in this journal, including terminal reviews.
// Absence alone is not proof that a process never ran or a write never began.
func (g *Gate) HasAttempt(ctx context.Context, project, attempt string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if g == nil || g.identity == "" || g.profile.ProjectID != project || !id.MatchString(attempt) {
		return false, ErrDenied
	}
	records, err := g.readJournal(ctx, attempt)
	if err != nil {
		return false, err
	}
	_, found := records[attempt]
	return found, ctx.Err()
}
