package analytics

import (
	"context"
	"errors"
)

var ErrFull = errors.New("analytics queue full; new records rejected")

// QueueStatus refers to pending observations, excluding the acknowledged archive.
// Rejected counts failed admissions, even if a later retry is successful.
type QueueStatus struct {
	MaxPending    int     `json:"maxPending"`
	Pending       int     `json:"pending"`
	PendingBytes  int64   `json:"pendingBytes"`
	Rejected      int64   `json:"rejected"`
	FirstRejected *string `json:"firstRejectedAt"`
	LastRejected  *string `json:"lastRejectedAt"`
}

func (s *Store) Queue(ctx context.Context) (QueueStatus, error) {
	var q QueueStatus
	err := s.db.QueryRowContext(ctx, `
 SELECT max_pending, rejected, first_rejected, last_rejected,
 (SELECT count(*) FROM events WHERE sent=0),
 (SELECT coalesce(sum(length(cast(payload as blob))),0) FROM events WHERE sent=0)
 FROM queue_state WHERE singleton=1`).Scan(&q.MaxPending, &q.Rejected, &q.FirstRejected, &q.LastRejected, &q.Pending, &q.PendingBytes)
	return q, err
}

// SetMaxPending persists the cap for all writers. Reducing the cap never
// evicts earlier events. New admissions wait for the queue to drain.
func (s *Store) SetMaxPending(ctx context.Context, n int) error {
	if n < 1 || n > 1000000 {
		return ErrInvalid
	}
	_, err := s.db.ExecContext(ctx, "UPDATE queue_state SET max_pending=? WHERE singleton=1", n)
	return err
}
