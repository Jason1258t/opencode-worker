package worker

import (
	"context"
	"fmt"
	"time"

	t "forge.local/contracts/taskservice/v1"
)

// One operation identity per lease version. If a reply is lost, consult
// the authoritative store before deciding whether another write is safe.
func extend(ctx context.Context, exec t.Execution, g t.Grant) (t.Grant, bool) {
	limit := g.ValidUntil.Add(-3 * time.Second)
	ctx, cancel := context.WithDeadline(ctx, limit)
	defer cancel()
	key := fmt.Sprintf("renew-%d-%s", g.ValidUntil.UnixNano(), g.AttemptID)
	write := t.Write{ActorID: g.WorkerID, IdempotencyKey: key}
	reconcile := false
	for i := 0; i < 3 && ctx.Err() == nil; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return t.Grant{}, false
			case <-time.After(time.Duration(i) * 150 * time.Millisecond):
			}
		}
		var next t.Grant
		if !reconcile {
			op, stop := context.WithTimeout(ctx, 3*time.Second)
			var err error
			next, err = exec.Renew(op, write, g)
			stop()
			reconcile = err != nil
		}
		if reconcile {
			op, stop := context.WithTimeout(ctx, 3*time.Second)
			state, e := exec.Lookup(op, g.Key, g.Generation, g.AttemptID)
			stop()
			if e != nil {
				continue
			}
			if state.Status != "active" || state.Grant == nil {
				break
			}
			next = *state.Grant
		}
		if ctx.Err() != nil || !time.Now().Before(limit) || next.Claim != g.Claim || g.Fence == "" || next.Fence != g.Fence {
			break
		}
		if next.ValidUntil.After(g.ValidUntil) {
			return next, true
		}
		if !reconcile || !next.ValidUntil.Equal(g.ValidUntil) {
			break
		}
		reconcile = false
	}
	return t.Grant{}, false
}

// The process must stop before the last proved lease expires, even when
// the main supervisor is blocked waiting on a different attempt.
func keepGrant(ctx context.Context, exec t.Execution, grant t.Grant) bool {
	for {
		remaining := time.Until(grant.ValidUntil)
		if remaining <= 5*time.Second {
			return false
		}
		timer := time.NewTimer(remaining / 2)
		select {
		case <-ctx.Done():
			timer.Stop()
			return true
		case <-timer.C:
		}
		next, ok := extend(ctx, exec, grant)
		if ctx.Err() != nil {
			return true
		}
		if !ok {
			return false
		}
		grant = next
	}
}
