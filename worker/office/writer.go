package office

import (
	"context"
	"errors"
	"math/rand/v2"
	"os"
	"sync"
	"syscall"
	"time"
)

// Queue contending writers per office, not per connection. The queue only
// grants a turn to start a transaction. SQLite owns the durable order.
type turn struct {
	gate chan struct{}
	refs int
}

var writers = struct {
	sync.Mutex
	byDir map[string]*turn
}{byDir: make(map[string]*turn)}

func writer(ctx context.Context, dir string) (func(), error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	writers.Lock()
	q := writers.byDir[dir]
	if q == nil {
		q = &turn{gate: make(chan struct{}, 1)}
		writers.byDir[dir] = q
	}
	q.refs++
	writers.Unlock()
	drop := func() {
		writers.Lock()
		q.refs--
		if q.refs == 0 {
			delete(writers.byDir, dir)
		}
		writers.Unlock()
	}
	select {
	case q.gate <- struct{}{}:
	case <-ctx.Done():
		drop()
		return nil, ctx.Err()
	}
	done := func() { <-q.gate; drop() }

	// Coordinate independent CLI processes using a directory descriptor.
	// Closing it on release or process death automatically drops the lock.
	f, e := os.OpenFile(dir, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if e != nil {
		done()
		return nil, e
	}
	release := func() { f.Close(); done() }
	for ctx.Err() == nil {
		e = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if e == nil {
			return release, nil
		}
		if !errors.Is(e, syscall.EWOULDBLOCK) && !errors.Is(e, syscall.EINTR) {
			release()
			return nil, e
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Duration(1+rand.IntN(10)) * time.Millisecond):
		}
	}
	release()
	return nil, ctx.Err()
}
