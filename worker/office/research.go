package office

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
)

// ResearchGrant comes from the operator, never from an order. Adapter must
// identify the exact search policy, including its endpoint and query.
type ResearchGrant struct {
	Project, Supervisor, Sender, Actor, Subject, Adapter string
}

// RunResearch handles a single addressed order. Never pass the order's free
// text to the provider. A committed reservation without a receipt needs
// reconciliation, even when the previous process died before the call.
func (s *Store) RunResearch(ctx context.Context, grant ResearchGrant, id string, lookup Adapter) (Finding, error) {
	if lookup == nil {
		return Finding{}, ErrDenied
	}
	job, f, err := s.collectResearch(ctx, grant, id, lookup)
	if err != nil {
		return Finding{}, err
	}
	if err = s.submitResearch(ctx, job, f); err != nil {
		return Finding{}, err
	}
	return f, nil
}

// CollectResearch seals a result locally before the broker can attest it.
// A nil adapter permits receipt lookup only, including after the deadline.
func (s *Store) CollectResearch(ctx context.Context, grant ResearchGrant, id string, lookup Adapter) (Finding, error) {
	_, f, err := s.collectResearch(ctx, grant, id, lookup)
	return f, err
}

// ConfirmResearch joins the broker's proof to the original sealed finding.
// It can neither reserve an order nor submit data supplied by the broker.
func (s *Store) ConfirmResearch(ctx context.Context, grant ResearchGrant, id, proof string) error {
	job, f, err := s.collectResearch(ctx, grant, id, nil)
	if err != nil {
		return err
	}
	if f.Evidence != proof {
		return ErrConflict
	}
	return s.submitResearch(ctx, job, f)
}

func (s *Store) collectResearch(ctx context.Context, grant ResearchGrant, id string, lookup Adapter) (Job, Finding, error) {
	m := s.cfg.Projects[grant.Project]
	if s.reader || m[grant.Supervisor].Role != "supervisor" || m[grant.Actor].Role != "researcher" ||
		m[grant.Sender].Role != "staff" || !idPattern.MatchString(id) || !refPattern.MatchString(grant.Subject) ||
		!refPattern.MatchString(grant.Adapter) {
		return Job{}, Finding{}, ErrDenied
	}
	p := Plan{Project: grant.Project, Supervisor: grant.Supervisor, Bindings: []Binding{
		{Actor: grant.Actor, Kind: "research", Subject: grant.Subject, Adapter: grant.Adapter},
	}}
	job, cached, err := s.researchJob(ctx, p, grant, id, lookup)
	if err != nil {
		return Job{}, Finding{}, err
	}
	if cached != nil {
		return job, *cached, nil
	}
	limited, cancel := context.WithDeadline(ctx, job.Deadline)
	defer cancel()
	if err = limited.Err(); err != nil {
		return Job{}, Finding{}, err
	}
	f, err := lookup(limited, job)
	if err != nil || limited.Err() != nil {
		return Job{}, Finding{}, errors.Join(err, limited.Err())
	}
	if err = s.recordReceipt(ctx, p, job, f); err != nil {
		return Job{}, Finding{}, err
	}
	return job, f, nil
}

func (s *Store) submitResearch(ctx context.Context, job Job, f Finding) error {
	// The same operation key also covers a lost reply after submission.
	res, err := s.submitFinding(ctx, job, f)
	if err != nil {
		return err
	}
	if res.Order.State != "submitted" && res.Order.State != "approved" {
		return ErrConflict
	}
	return nil
}

func (s *Store) researchJob(ctx context.Context, p Plan, g ResearchGrant, id string, lookup Adapter) (Job, *Finding, error) {
	release, err := s.writeTurn(ctx)
	if err != nil {
		return Job{}, nil, err
	}
	defer release()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Job{}, nil, err
	}
	defer tx.Rollback()
	if err = s.lockOrder(ctx, tx, p.Project, id); err != nil {
		return Job{}, nil, err
	}
	m := s.cfg.Projects[p.Project]
	x := &session{s, tx, g.Actor, m[g.Actor], p.Project, s.now()}
	o, err := x.get(id)
	if err != nil {
		return Job{}, nil, err
	}
	if o.Project != p.Project || o.ID != id || o.Kind != "research" || o.Subject != g.Subject ||
		o.Sender != g.Sender || o.SenderRole != m[g.Sender] || o.Target != g.Actor || o.TargetRole != m[g.Actor] {
		return Job{}, nil, ErrDenied
	}
	if o.State == "issued" && lookup != nil {
		job, fn, err := x.reserveJob(o, lookup)
		if err == nil && fn == nil {
			err = ErrConflict
		}
		return job, nil, err
	}
	if (o.State != "unknown" && o.State != "submitted" && o.State != "approved") || len(o.History) < 3 {
		return Job{}, nil, ErrConflict
	}
	// Verify the exact pre-submission snapshot sealed by recordReceipt.
	// Never treat an arbitrary manual submission as a search result.
	o.State, o.History = "unknown", o.History[:3]
	raw, err := json.Marshal(o)
	if err != nil {
		return Job{}, nil, err
	}
	var op string
	var payload, sum []byte
	err = tx.QueryRowContext(ctx, `select operation,payload,checksum from office_dispatch_receipts
 where project=$1 and order_id=$2 and length(payload) between 1 and 32768`, p.Project, id).Scan(&op, &payload, &sum)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, nil, ErrConflict
	}
	if err != nil {
		return Job{}, nil, err
	}
	var r dispatchReceipt
	if len(sum) != 32 || sha256.Sum256(payload) != [32]byte(sum) || json.Unmarshal(payload, &r) != nil ||
		!s.matchesReceipt(p, id, op, raw, r) {
		return Job{}, nil, ErrConflict
	}
	return r.Job, &r.Finding, nil
}
