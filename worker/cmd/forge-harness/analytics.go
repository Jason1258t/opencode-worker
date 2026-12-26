package main

import (
	"context"
	"fmt"
	"os"
	"sync"
	"time"

	"forge.local/analytics"
	"forge.local/gateway"
)

// A blocked optional sink must never block the relay or change routing.
// This buffer belongs to one short-lived CLI process. Only Store records
// are durable. A full buffer or failed write means incomplete observations.
type observations struct {
	mu    sync.Mutex
	queue chan gateway.Observation
	done  chan struct{}
}

func startAnalytics(path, summary, origin, harness, model string) *observations {
	if path == "" {
		return nil
	}
	queue := make(chan gateway.Observation, 64)
	s := &observations{queue: queue, done: make(chan struct{})}
	go func() {
		defer close(s.done)
		db, err := analytics.Open(path)
		if err != nil {
			fmt.Fprintln(os.Stderr, "analytics unavailable")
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
				fmt.Fprintln(os.Stderr, "analytics call not saved")
			}
		}
		if summary != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := db.Export(ctx, summary); err != nil {
				fmt.Fprintln(os.Stderr, "analytics export failed")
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
		return
	}
	select {
	case <-s.done:
	case s.queue <- o:
	default:
		fmt.Fprintln(os.Stderr, "analytics buffer full")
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
	select {
	case <-s.done:
	case <-time.After(2 * time.Second):
		fmt.Fprintln(os.Stderr, "analytics flush timed out")
	}
}
