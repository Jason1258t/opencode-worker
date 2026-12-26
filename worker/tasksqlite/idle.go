package tasksqlite

import (
	"context"
	t "forge.local/contracts/taskservice/v1"
)

// WhileIdle serializes an atomic local profile swap with claims and enqueue.
// No network calls or calls back to this store are allowed in publish.
func (s *Store) WhileIdle(ctx context.Context, project string, publish func() error) error {
	tx, e := s.db.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	cards, e := load(tx, project)
	if e != nil {
		return e
	}
	for _, card := range cards {
		switch card.Status {
		case "pending", "done", "failed", "cancelled":
		default:
			return t.ErrState
		}
	}
	if e = ctx.Err(); e != nil {
		return e
	}
	return publish()
}
