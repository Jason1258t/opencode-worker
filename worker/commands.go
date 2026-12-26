package worker

import (
	"context"
	"time"

	t "forge.local/contracts/taskservice/v1"
)

type Command struct {
	ID        string    `json:"commandId"`
	Epoch     string    `json:"expectedEpoch"`
	Actor     string    `json:"actorId"`
	Action    string    `json:"action"`
	AttemptID string    `json:"attemptId,omitempty"`
	Expires   time.Time `json:"expiresAt,omitzero"`
}
type Result struct {
	Intent   Command   `json:"intent"`
	Phase    string    `json:"phase"`
	Reason   string    `json:"reason,omitempty"`
	State    *State    `json:"state,omitempty"`
	Recorded time.Time `json:"recordedAt"`
}

// Disk I/O in a supervisor tick must not consume the whole CLI deadline.
// Never queue a delayed command after its caller has already been answered.
func (w *Worker) lockControl(ctx context.Context) bool {
	if ctx.Err() == nil && w.mu.TryLock() {
		return true
	}
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
			if ctx.Err() == nil && w.mu.TryLock() {
				return true
			}
		}
	}
}

func unknownCommand(c Command) Result {
	return Result{Intent: c, Phase: "unknown", Reason: "reconcile", Recorded: time.Now().UTC()}
}

func (w *Worker) Lookup(id string) Result {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if !w.lockControl(ctx) {
		return unknownCommand(Command{ID: id, Epoch: w.epoch})
	}
	defer w.mu.Unlock()
	if v, ok := w.durable.Commands[id]; ok {
		return v
	}
	return Result{Intent: Command{ID: id, Epoch: w.epoch}, Phase: "unknown", Reason: "not_found", Recorded: time.Now().UTC()}
}

// Apply checkpoints acceptance before effects. accepted on disk after a crash
// means that no local effect committed. Lookup never advances the command.
func (w *Worker) Apply(c Command, allowed bool, accepted func(Result)) (Result, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if !w.lockControl(ctx) {
		return unknownCommand(c), t.ErrUnknown
	}
	defer w.mu.Unlock()
	if w.fault != nil {
		return unknownCommand(c), t.ErrUnknown
	}
	if c.ID == "" || c.Actor == "" {
		return Result{}, ErrInvalid
	}
	if old, ok := w.durable.Commands[c.ID]; ok {
		if c.Epoch == "" {
			c.Epoch = old.Intent.Epoch
		}
		if old.Intent != c {
			return Result{}, t.ErrKeyReuse
		}
		return old, nil
	}
	if c.Epoch == "" {
		c.Epoch = w.epoch
	}
	// Only expose command effects after the final checkpoint. On a
	// storage error we keep previous receipts and the pre-command view.
	paused, stopping, next := w.durable.Paused, w.stopping, w.provisioner.next
	var target *attempt
	var cancelled bool
	unknown := func() (Result, error) {
		w.durable.Paused, w.stopping, w.provisioner.next = paused, stopping, next
		if target != nil {
			target.Cancel = cancelled
		}
		result := unknownCommand(c)
		w.durable.Commands[c.ID] = result
		return result, t.ErrUnknown
	}
	r := Result{Intent: c, Recorded: time.Now().UTC(), Phase: "rejected"}
	switch {
	case !allowed:
		r.Reason = "forbidden"
	case c.Epoch != "" && c.Epoch != w.epoch:
		r.Reason = "stale_epoch"
	case !c.Expires.IsZero() && !time.Now().Before(c.Expires):
		r.Phase = "expired"
		r.Reason = "expired"
	case c.Action != "pause" && c.Action != "resume" && c.Action != "cancelAttempt" && !(c.Action == "stop" && c.Actor == "local"):
		r.Reason = "invalid_request"
	default:
		if c.Action == "cancelAttempt" {
			for _, a := range w.durable.Attempts {
				if a.Claim.AttemptID == c.AttemptID && a.Stage == "running" {
					target, cancelled = a, a.Cancel
					break
				}
			}
			if target == nil {
				r.Reason = "not_running"
				break
			}
		}
		r.Phase = "accepted"
		w.durable.Commands[c.ID] = r
		if e := w.saveCheckpoint(ctx); e != nil {
			return unknown()
		}
		if accepted != nil {
			accepted(r)
		}
		if !c.Expires.IsZero() && !time.Now().Before(c.Expires) {
			r.Phase = "expired"
			r.Reason = "expired"
			break
		}
		if target != nil {
			target.Cancel = true
		} else if c.Action == "stop" {
			w.stopping = true
		} else {
			w.durable.Paused = c.Action == "pause"
			w.provisioner.next = time.Time{}
		}
		r.Phase = "applied"
		state := w.stateView()
		state.Revision++
		r.State = &state
	}
	r.Recorded = time.Now().UTC()
	w.durable.Commands[c.ID] = r
	if e := w.saveCheckpoint(ctx); e != nil {
		return unknown()
	}
	return r, nil
}
