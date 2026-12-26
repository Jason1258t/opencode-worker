// Package delivery binds a local review to one immutable package and delivery plan.
package delivery

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	st "forge.local/contracts/storage/v1"
)

var (
	ErrDenied      = errors.New("delivery: missing or invalid authorization")
	ErrConflict    = errors.New("delivery: conflicting order or destination")
	ErrUnknown     = errors.New("delivery: effect unconfirmed, reconcile before further action")
	ErrUnsupported = errors.New("delivery: adapter unavailable")
	ErrDigest      = errors.New("delivery: package SHA-256 mismatch")
	id             = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	digest         = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

const MaxBytes = 8 << 20

type Step struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
	Ref    string `json:"ref,omitempty"`
}

// Steps are mandatory and ordered. Omitted kinds are forbidden.
type Profile struct {
	Chain     *ChainPolicy `json:"chain,omitempty"`
	verified  *verifiedTree
	Patch     *PatchPolicy `json:"patch,omitempty"`
	Version   int          `json:"version"`
	ProjectID string       `json:"projectId"`
	Reviewer  string       `json:"reviewer"`
	Publisher string       `json:"publisher"`
	Steps     []Step       `json:"steps"`
}

type Order struct {
	ID        string    `json:"id"`
	ProjectID string    `json:"projectId"`
	Owner     string    `json:"owner"`
	ExpiresAt time.Time `json:"expiresAt"`
	SHA256    string    `json:"sha256"`
}

type AcceptanceOrder struct {
	Order
	TaskID    string `json:"taskId,omitempty"`
	AttemptID string `json:"attemptId,omitempty"`
}

type DeliveryOrder struct {
	Order
	AcceptanceID string   `json:"acceptanceId"`
	Actions      []string `json:"actions"`
}

type Decision struct {
	Order         AcceptanceOrder `json:"order"`
	ProfileSHA256 string          `json:"profileSha256"`
	Accepted      bool            `json:"accepted"`
	Reason        string          `json:"reason"`
	Proof         *PatchProof     `json:"proof,omitempty"`
	Check         string          `json:"check"`
	At            time.Time       `json:"at"`
}

type Record struct {
	Closure  *ReviewClosure `json:"closure,omitempty"`
	Steps    []Step         `json:"steps"`
	Decision Decision       `json:"decision"`
	Delivery *DeliveryOrder `json:"delivery,omitempty"`
	Receipts []st.Receipt   `json:"receipts,omitempty"`
}

type Request struct {
	Step
	OperationID, ProjectID, SHA256 string
	Patch                          *PatchPolicy
	Proof                          *PatchProof
	verified                       *verifiedTree
}

// Inspect returns empty evidence only for authoritative absence. Return
// ErrConflict for an occupied target, any other error for inconclusive reads.
// Evidence must be safe to persist. Apply's response is never proof of delivery.
type Adapter interface {
	Inspect(context.Context, Request) (evidence string, err error)
	Apply(context.Context, Request, []byte) error
}

// This private capability belongs to adapters that can distinguish their
// own preflight failure from an ambiguous publication. A negative readback
// or a failed Apply from an ordinary adapter is never sufficient.
type preSendProof interface {
	notSent(error) bool
}

type Service struct {
	StateDir string
	Adapters map[string]Adapter
}

func (p Profile) fingerprint() string {
	data, _ := json.Marshal(p)
	if v := p.verified; v != nil {
		return sum([]byte(sum(data) + "/" + v.attempt + "/" + v.base + "/" + v.tree))
	}
	return sum(data)
}

func sum(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

func (p Profile) valid(allowTemplates bool) bool {
	if p.Version != 1 || !id.MatchString(p.ProjectID) || !id.MatchString(p.Reviewer) || !id.MatchString(p.Publisher) || len(p.Steps) == 0 {
		return false
	}
	if p.Chain != nil {
		return p.validChain(allowTemplates)
	}
	if p.verified != nil {
		return false
	}
	seen := map[string]bool{}
	for i, step := range p.Steps {
		switch step.Kind {
		case "branch", "release":
			if step.Kind == "release" && strings.Contains(step.Target, "://") && (!validEndpoint(step.Target) || !id.MatchString(step.Ref)) {
				return false
			}
			if step.Ref == "" {
				return false
			}
		case "merge":
			if (p.Patch != nil) != (step.Ref != "") {
				return false
			}
		case "pr", "deploy", "terminal":
			if step.Ref != "" || step.Kind == "terminal" && i != len(p.Steps)-1 {
				return false
			}
		default:
			return false
		}
		if seen[step.Kind] || strings.TrimSpace(step.Target) == "" || !step.validDestination(allowTemplates) {
			return false
		}
		seen[step.Kind] = true
	}
	return p.Patch == nil || seen["merge"] && p.Patch.valid()
}

func (o Order) authorized(p Profile, actor, role string) bool {
	return p.valid(false) && o.ProjectID == p.ProjectID && o.Owner == role && actor == role && id.MatchString(o.ID) && digest.MatchString(o.SHA256)
}

// Read once into a private snapshot. No adapter ever reopens the input path.
func snapshot(path, want string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > MaxBytes {
		return nil, errors.New("expected a regular package up to 8 MiB")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, MaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > MaxBytes || sum(b) != want {
		return nil, ErrDigest
	}
	return b, nil
}

// Review records a verdict from the authorized reviewer and verifies the package.
func (s Service) Review(p Profile, o AcceptanceOrder, actor, path string, accept bool, reason string) (Record, error) {
	if !o.authorized(p, actor, p.Reviewer) || o.TaskID != "" && !id.MatchString(o.TaskID) || o.AttemptID != "" && !id.MatchString(o.AttemptID) || strings.TrimSpace(reason) == "" || len(reason) > 512 {
		return Record{}, ErrDenied
	}
	if p.Chain != nil && (o.ID != p.verified.attempt || o.AttemptID != o.ID || o.TaskID == "") {
		return Record{}, ErrDenied
	}
	data, err := snapshot(path, o.SHA256)
	if err != nil {
		return Record{}, err
	}
	return s.withRecord(p.ProjectID, o.ID, func(r *Record, save func() error) error {
		d := Decision{Order: o, ProfileSHA256: p.fingerprint(), Accepted: accept, Reason: reason, Check: "sha256-v1", At: time.Now().UTC()}
		if accept && (p.Patch != nil || p.Chain != nil) {
			d.Check = p.patchCheck()
			d.Proof = r.Decision.Proof
		}
		if r.Closure != nil {
			return ErrDenied
		}
		if r.Decision.Order.ID != "" {
			d.At = r.Decision.At
			if !equal(d, r.Decision) {
				return ErrConflict
			}
			return nil
		}
		if !d.At.Before(o.ExpiresAt) {
			return ErrDenied
		}
		if accept && (p.Patch != nil || p.Chain != nil) {
			ctx, cancel := context.WithDeadline(context.Background(), o.ExpiresAt)
			defer cancel()
			if p.Chain != nil {
				g := Gate{dir: s.StateDir, profile: p}
				_, base, err := g.NextBase(ctx, p.ProjectID, p.Chain.BaseCommit)
				if err != nil {
					return err
				}
				if base != p.verified.base {
					return ErrConflict
				}
			}
			i := slices.IndexFunc(p.Steps, func(s Step) bool { return s.Kind == "merge" })
			req := Request{Step: p.Steps[i], ProjectID: p.ProjectID, SHA256: o.SHA256, Patch: p.Patch, verified: p.verified}
			proof, err := preparePatch(ctx, req, data, true)
			if err != nil {
				return err
			}
			d.Proof = &proof
			d.At = time.Now().UTC()
			if !d.At.Before(o.ExpiresAt) {
				return ErrDenied
			}
		}
		r.Steps = slices.Clone(p.Steps)
		r.Decision = d
		return save()
	})
}

func (s Service) Status(project, acceptance string) (Record, error) {
	return s.withRecord(project, acceptance, func(r *Record, _ func() error) error {
		if r.Decision.Order.ID == "" {
			return os.ErrNotExist
		}
		return nil
	})
}

// Deliver runs the ordered plan.
func (s Service) Deliver(ctx context.Context, p Profile, o DeliveryOrder, actor, path string) (Record, error) {
	return s.run(ctx, p, o, actor, path, false)
}

// Reconcile only reads destinations, even when the package has disappeared
// or the original authority to write has expired.
func (s Service) Reconcile(ctx context.Context, p Profile, o DeliveryOrder, actor string) (Record, error) {
	return s.run(ctx, p, o, actor, "", true)
}

func (o DeliveryOrder) authorizedPlan(p Profile, actor string) bool {
	if !o.authorized(p, actor, p.Publisher) || !id.MatchString(o.AcceptanceID) || o.ID == o.AcceptanceID || len(o.Actions) != len(p.Steps) {
		return false
	}
	if p.Chain != nil && p.verified.attempt != o.AcceptanceID {
		return false
	}
	for i, step := range p.Steps {
		if o.Actions[i] != step.Kind {
			return false
		}
	}
	return true
}

func (o DeliveryOrder) operationID(kind string) string {
	return sum([]byte(o.ProjectID + "/" + o.AcceptanceID + "/" + o.ID + "/" + kind))
}

func (s Service) run(ctx context.Context, p Profile, o DeliveryOrder, actor, path string, readOnly bool) (Record, error) {
	if !o.authorizedPlan(p, actor) {
		return Record{}, ErrDenied
	}
	return s.withRecord(p.ProjectID, o.AcceptanceID, func(r *Record, save func() error) error {
		d := r.Decision
		if r.Closure != nil || !d.Accepted || d.ProfileSHA256 != p.fingerprint() || !slices.Equal(r.Steps, p.Steps) || d.Order.SHA256 != o.SHA256 || d.Order.Owner != p.Reviewer {
			return ErrDenied
		}
		expires := o.ExpiresAt
		if d.Order.ExpiresAt.Before(expires) {
			expires = d.Order.ExpiresAt
		}
		if r.Delivery != nil && !equal(*r.Delivery, o) {
			return ErrConflict
		}
		if p.Chain != nil {
			g := Gate{dir: s.StateDir, profile: p}
			records, err := g.readJournal(ctx, o.AcceptanceID)
			if err != nil {
				return err
			}
			if !equal(records[o.AcceptanceID], *r) {
				return ErrConflict
			}
			tip, err := g.verifyChain(ctx, records, o.AcceptanceID)
			if err != nil {
				return err
			}
			// A later confirmed commit may now be the tip. The full chain
			// check also verified this exact historical delivery.
			if readOnly && r.Delivery != nil && r.Receipts[len(p.Steps)-1].Status == "confirmed" && (!p.RemoteChain() || tip != d.Proof.Commit) {
				return nil
			}
		}
		if p.RemoteChain() && (s.Adapters["branch"] == nil || s.Adapters["pull_request"] == nil) {
			return ErrUnsupported
		}
		var data []byte
		if !readOnly {
			if !time.Now().Before(expires) {
				return ErrDenied
			}
			var err error
			data, err = snapshot(path, o.SHA256)
			if err != nil {
				return err
			}
		}
		if r.Delivery == nil {
			if readOnly {
				return os.ErrNotExist
			}
			r.Delivery = &o
			for _, step := range p.Steps {
				key := o.operationID(step.Kind)
				r.Receipts = append(r.Receipts, st.Receipt{Kind: step.Kind, OperationID: key, Status: "pending"})
			}
			if err := save(); err != nil {
				return err
			}
		}
		if len(r.Receipts) != len(p.Steps) {
			return ErrConflict
		}
		for i, step := range p.Steps {
			receipt := &r.Receipts[i]
			if receipt.Kind != step.Kind {
				return ErrConflict
			}
			if receipt.Status != "pending" && receipt.Status != "unknown" && receipt.Status != "confirmed" {
				return ErrConflict
			}
			if readOnly && receipt.Status == "pending" {
				return nil
			}
			a := s.Adapters[step.Kind]
			if a == nil {
				return fmt.Errorf("%w: %s", ErrUnsupported, step.Kind)
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			req := Request{Step: step, OperationID: receipt.OperationID, ProjectID: p.ProjectID, SHA256: o.SHA256}
			if step.Kind == "merge" || p.Chain != nil {
				req.Proof = d.Proof
				req.Patch = p.Patch
				req.verified = p.verified
			}
			if err := advance(ctx, a, req, receipt, data, expires, save); err != nil {
				return err
			}
		}
		return nil
	})
}

func advance(ctx context.Context, a Adapter, req Request, receipt *st.Receipt, data []byte, expires time.Time, save func() error) error {
	evidence, err := a.Inspect(ctx, req)
	if receipt.Status == "confirmed" {
		if err != nil {
			return err
		}
		if evidence == "" || evidence != receipt.Evidence {
			return ErrConflict
		}
		return nil
	}
	if receipt.Status == "pending" && err == nil && evidence == "" {
		if !time.Now().Before(expires) {
			return ErrDenied
		}
		// A crash from here on leaves an unknown until we observe the
		// effect or durably record proof from this call that it never sent.
		receipt.Status = "unknown"
		if err = save(); err != nil {
			return err
		}
		if !time.Now().Before(expires) {
			return ErrDenied
		}
		writeCtx, cancel := context.WithDeadline(ctx, expires)
		writeErr := a.Apply(writeCtx, req, slices.Clone(data))
		cancel()
		if proof, ok := a.(preSendProof); ok && writeErr != nil && proof.notSent(writeErr) {
			// Only the direct result of this invocation can undo its intent.
			// A crash or failed save must leave older unknowns untouched.
			receipt.Status = "pending"
			if err = save(); err != nil {
				return errors.Join(ErrUnknown, err)
			}
			return writeErr
		}
		evidence, err = a.Inspect(ctx, req)
		// A 422 can also mean the PR already exists. Only record a
		// rejection after a successful, empty readback on the pinned refs.
		if errors.Is(writeErr, errPRRejected) && err == nil && evidence == "" {
			receipt.Evidence = errPRRejected.Error()
			err = ErrConflict
		}
	}
	switch {
	case errors.Is(err, ErrConflict):
		receipt.Status = "failed"
		if err = save(); err != nil {
			return err
		}
		return ErrConflict
	case receipt.Status == "unknown" && (err != nil || evidence == ""):
		return ErrUnknown
	case err != nil:
		return err
	case evidence == "" || len(evidence) > 512:
		return ErrUnknown
	default:
		receipt.Status = "confirmed"
		receipt.Evidence = evidence
		return save()
	}
}
