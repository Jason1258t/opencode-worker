package main

import (
	"context"
	"errors"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/archive"
	"github.com/nats-io/nats.go"
)

type session struct {
	next  func(context.Context, func(context.Context, exchange.Event) error) error
	apply func(context.Context, exchange.Event) error
	prune func(context.Context, string) (int64, error)
	close func()
}
type connector func(context.Context, config) (*session, error)

var (
	errIdle    = errors.New("idle")
	errPending = errors.New("confirmation incomplete")
)

func permanent(err error) bool {
	for _, e := range []error{archive.ErrInvalid, archive.ErrConflict, archive.ErrDenied, exchange.ErrInvalid, exchange.ErrConflict, nats.ErrAuthorization, nats.ErrAuthExpired, nats.ErrAuthRevoked, errIdle, errPending} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

// A reconnect always uses the same durable feed. Never advance the consumer
// ourselves, including when a write may have committed before a disconnect.
func run(ctx context.Context, c config, open connector) error {
	failures := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		started, cancel := context.WithTimeout(ctx, 10*time.Second)
		s, e := open(started, c)
		cancel()
		if e == nil {
			e = s.consume(ctx, c, func() { failures = 0 })
			s.close()
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if e == nil || permanent(e) || failures >= 3 {
			return e
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After((200 * time.Millisecond) << failures):
		}
		failures++
	}
}

func (s *session) consume(ctx context.Context, c config, confirmed func()) error {
	var pruneAt time.Time
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if time.Until(pruneAt) < 10*time.Millisecond {
			work, stop := context.WithTimeout(ctx, 10*time.Second)
			_, e := s.prune(work, c.project)
			stop()
			if e != nil {
				return e
			}
			pruneAt = time.Now().Add(c.interval)
		}
		wait := 5 * time.Second
		if !c.once {
			wait = min(wait, time.Until(pruneAt))
		}
		if wait < time.Millisecond {
			continue
		}
		poll, cancel := context.WithTimeout(ctx, wait)
		delivered := false
		e := s.next(poll, func(work context.Context, event exchange.Event) error {
			delivered = true
			if event.Project != c.project {
				return exchange.ErrInvalid
			}
			// One in-place retry is safe for the same project and revision.
			err := s.apply(work, event)
			if !errors.Is(err, archive.ErrUnavailable) {
				return err
			}
			select {
			case <-work.Done():
				return work.Err()
			case <-time.After(150 * time.Millisecond):
				return s.apply(work, event)
			}
		})
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !delivered && errors.Is(e, context.DeadlineExceeded) {
			if c.once {
				return errIdle
			}
			continue
		}
		if e != nil {
			// A second pull in once mode could process a different event after a
			// successful commit and a lost acknowledgement.
			if c.once && delivered {
				return errPending
			}
			return e
		}
		if !delivered {
			return exchange.ErrInvalid
		}
		confirmed()
		if c.once {
			return nil
		}
	}
}
