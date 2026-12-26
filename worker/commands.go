package worker

import (
	"errors"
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

func (w *Worker) Lookup(id string) Result {
	w.mu.Lock()
	defer w.mu.Unlock()
	if v, ok := w.durable.Commands[id]; ok {
		return v
	}
	return Result{Intent: Command{ID: id, Epoch: w.epoch}, Phase: "unknown", Reason: "not_found", Recorded: time.Now().UTC()}
}

// Apply checkpoints acceptance before effects. accepted on disk after a crash
// means that no local effect committed. Lookup never advances the command.
func (w *Worker) Apply(c Command, allowed bool, accepted func(Result)) (Result, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.fault != nil {
		return Result{}, t.ErrUnknown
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
		var target *attempt
		if c.Action == "cancelAttempt" {
			for _, a := range w.durable.Attempts {
				if a.Claim.AttemptID == c.AttemptID && a.Stage == "running" {
					target = a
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
		if e := w.save(); e != nil {
			return Result{}, t.ErrUnknown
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
	if e := w.save(); e != nil {
		return Result{}, errors.Join(t.ErrUnknown, e)
	}
	return r, nil
}
