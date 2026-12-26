package office

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"unicode/utf8"
)

// Append-only within the operator's private database. The checksum detects
// storage corruption, not an attacker controlling the operator account.
const receiptSchema = `create table if not exists office_dispatch_receipts (
 operation text primary key not null check(length(operation)=64),
 project text not null, order_id text not null,
 payload blob not null check(length(payload) between 1 and 32768),
 checksum blob not null check(length(checksum)=32),
 unique(project,order_id))`

type dispatchReceipt struct {
	Version    int
	Supervisor string
	Owner      Member
	Adapter    string
	Job        Job
	OrderHash  [32]byte
	Finding    Finding
}

func (p Plan) adapterFor(j Job) string {
	for _, b := range p.Bindings {
		if b.Actor == j.Actor && b.Kind == j.Kind && b.Subject == j.Subject {
			return b.Adapter
		}
	}
	return ""
}

func (s *Store) matchesReceipt(p Plan, id, operation string, raw []byte, r dispatchReceipt) bool {
	j, f := r.Job, r.Finding
	members := s.cfg.Projects[p.Project]
	if r.Version != 1 || r.Supervisor != p.Supervisor || r.Owner != members[p.Supervisor] ||
		j.Project != p.Project || j.ID != id || operation != j.Operation ||
		operation != fmt.Sprintf("%x", sha256.Sum256([]byte(p.Project+"/"+id))) ||
		r.Adapter == "" || p.adapterFor(j) != r.Adapter || sha256.Sum256(raw) != r.OrderHash ||
		!validText(f.Text, 4096) || !utf8.ValidString(f.Text) || !refPattern.MatchString(f.Evidence) ||
		sensitive.MatchString(f.Text+"\n"+f.Evidence) {
		return false
	}
	var o Order
	if json.Unmarshal(raw, &o) != nil || o.State != "unknown" || len(o.History) != 3 ||
		o.Project != p.Project || o.ID != id || o.Target != j.Actor || o.Kind != j.Kind || o.Subject != j.Subject ||
		o.Attempt != j.Attempt || !j.Deadline.Equal(o.Deadline) || members[o.Target] != o.TargetRole ||
		members[o.Sender] != o.SenderRole || o.Sender == o.Target ||
		((o.Kind == "cleanup" || o.Kind == "documentation") && o.Sender != p.Supervisor) {
		return false
	}
	start, hold := o.History[1], o.History[2]
	return start.State == "running" && hold.State == "unknown" && start.Actor == j.Actor && hold.Actor == j.Actor &&
		start.Evidence == operation && hold.Evidence == operation && start.At.Equal(hold.At)
}

// This INSERT is committed separately, before the state transition. A second
// result must never overwrite the first, even if a process restarts.
func (s *Store) recordReceipt(ctx context.Context, p Plan, j Job, f Finding) error {
	release, e := s.writeTurn(ctx)
	if e != nil {
		return e
	}
	defer release()
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if e = s.lockOrder(ctx, tx, p.Project, j.ID); e != nil {
		return e
	}
	var raw []byte
	if err := tx.QueryRowContext(ctx, "select body from orders where project=$1 and id=$2", p.Project, j.ID).Scan(&raw); err != nil {
		return err
	}
	r := dispatchReceipt{Version: 1, Supervisor: p.Supervisor, Owner: s.cfg.Projects[p.Project][p.Supervisor], Adapter: p.adapterFor(j), Job: j, OrderHash: sha256.Sum256(raw), Finding: f}
	if !s.matchesReceipt(p, j.ID, j.Operation, raw, r) {
		return ErrInvalid
	}
	payload, err := json.Marshal(r)
	if err != nil || len(payload) > 32768 {
		return ErrInvalid
	}
	sum := sha256.Sum256(payload)
	_, err = tx.ExecContext(ctx, `insert into office_dispatch_receipts(operation,project,order_id,payload,checksum) values($1,$2,$3,$4,$5)`,
		j.Operation, p.Project, j.ID, payload, sum[:])
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) submitFinding(ctx context.Context, j Job, f Finding) (Result, error) {
	return s.Do(ctx, j.Actor, Request{Action: "reconcile", Project: j.Project, ID: j.ID, Key: "finish-" + j.Operation, Text: f.Text, Evidence: f.Evidence})
}

func (s *Store) recoverReceipts(ctx context.Context, p Plan) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `select r.operation,r.order_id,r.payload,r.checksum,o.body
 from office_dispatch_receipts r join orders o on o.project=r.project and o.id=r.order_id
 where r.project=$1 and (o.body->>'state')='unknown'
 and length(r.payload) between 1 and 32768 and length(r.checksum)=32 order by r.rowid`, p.Project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var pending []dispatchReceipt
	for rows.Next() {
		var op, id string
		var raw, payload, sum []byte
		if err := rows.Scan(&op, &id, &payload, &sum, &raw); err != nil {
			return nil, err
		}
		var r dispatchReceipt
		if len(sum) != 32 || sha256.Sum256(payload) != [32]byte(sum) || json.Unmarshal(payload, &r) != nil ||
			!s.matchesReceipt(p, id, op, raw, r) {
			continue
		}
		pending = append(pending, r)
		if len(pending) == 32 {
			break
		}
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, err
	}
	var ids []string
	// unknown has only one outgoing edge. A concurrent manual resolution
	// cannot return to unknown. Do rechecks state and deduplicates finish keys.
	for _, r := range pending {
		res, err := s.submitFinding(ctx, r.Job, r.Finding)
		if errors.Is(err, ErrConflict) || errors.Is(err, ErrKeyReuse) {
			continue
		}
		if err != nil {
			return ids, err
		}
		if !res.Replay {
			ids = append(ids, r.Job.ID)
		}
	}
	return ids, nil
}
