package main

import (
	"context"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"forge.local/analytics"
	"forge.local/analytics/snapshot"
	"forge.local/gateway"
)

// A blocked optional sink must never block the relay or change routing.
// This buffer belongs to one short-lived CLI process. Only Store records
// are durable. A full buffer or failed write means incomplete observations.
type observations struct {
	mu      sync.Mutex
	queue   chan gateway.Observation
	done    chan struct{}
	summary string
	missed  atomic.Bool
	marked  chan struct{}
}

// A full buffer can be observed on the relay path. Do no I/O there, even
// when stderr or the summary filesystem is blocked.
func (s *observations) gap(reason string) {
	if !s.missed.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer close(s.marked)
		if s.summary != "" {
			if err := snapshot.MarkIncomplete(s.summary); err != nil {
				fmt.Fprintln(os.Stderr, "analytics warning not saved")
			}
		}
		fmt.Fprintln(os.Stderr, reason)
	}()
}

func newObservations(summary string) *observations {
	return &observations{
		summary: summary, queue: make(chan gateway.Observation, 64),
		done: make(chan struct{}), marked: make(chan struct{}),
	}
}

func startAnalytics(path, summary, origin, harness, model string) *observations {
	if path == "" {
		return nil
	}
	s := newObservations(summary)
	queue := s.queue
	go func() {
		defer close(s.done)
		db, err := analytics.Open(path)
		if err != nil {
			s.gap("analytics unavailable")
			return
		}
		defer db.Close()
		for o := range queue {
			request := analytics.Event{ID: "req-" + o.RequestID, Origin: origin, Model: model, Harness: harness, Kind: "request", RequestID: o.RequestID}
			call := request
			call.ID, call.Kind, call.Model = "call-"+o.CallID, "call", o.Model
			call.CallID, call.Outcome = o.CallID, o.Outcome
			call.TTFTMs, call.OutputTokens = o.TTFTMs, o.OutputTokens
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			err = db.RecordBatch(ctx, request, call)
			cancel()
			if err != nil {
				s.gap("analytics call not saved")
			}
		}
		if summary != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := db.Export(ctx, summary); err != nil {
				s.gap("analytics export failed")
			}
		}
	}()
	return s
}

func (s *observations) enqueue(o gateway.Observation) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.queue == nil {
		s.gap("analytics observation after shutdown")
		return
	}
	select {
	case <-s.done:
		s.gap("analytics unavailable")
	case s.queue <- o:
	default:
		s.gap("analytics buffer full")
	}
}

func (s *observations) finish() {
	if s == nil {
		return
	}
	// A forced relay shutdown may leave a final callback in flight.
	s.mu.Lock()
	close(s.queue)
	s.queue = nil
	s.mu.Unlock()
	// Leave room for an asynchronous warning within the original deadline.
	const limit = 2 * time.Second
	wait := limit
	if s.summary != "" {
		wait -= 100 * time.Millisecond
	}
	deadline := time.Now().Add(limit)
	select {
	case <-s.done:
	case <-time.After(wait):
		s.gap("analytics flush timed out")
	}
	if s.missed.Load() {
		select {
		case <-s.marked:
		case <-time.After(time.Until(deadline)):
		}
	}
}
