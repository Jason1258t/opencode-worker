package office

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestWritersAcrossProcesses(t *testing.T) {
	if worker := os.Getenv("FORGE_TEST_ORDER_WRITER"); worker != "" {
		s := fixture(t, os.Getenv("FORGE_TEST_SHARED_OFFICE"), roster(t))
		for i := range 32 {
			req := issue(fmt.Sprintf("from-%s-%d", worker, i), "research", "bob", "topic")
			ok(t, s, "alice", req)
			if !ok(t, s, "alice", req).Replay {
				t.Fatal("missing deduplication")
			}
		}
		return
	}
	dir := filepath.Join(t.TempDir(), "office")
	var group sync.WaitGroup
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	for i := range 8 {
		group.Add(1)
		go func() {
			defer group.Done()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWritersAcrossProcesses$")
			cmd.Env = append(os.Environ(), "FORGE_TEST_SHARED_OFFICE="+dir, fmt.Sprintf("FORGE_TEST_ORDER_WRITER=%d", i))
			if b, err := cmd.CombinedOutput(); err != nil {
				t.Errorf("%v %s", err, b)
			}
		}()
	}
	group.Wait()
	s := fixture(t, dir, roster(t))
	var count, intents int
	if err := s.db.QueryRow("select (select count(*) from orders),(select count(*) from intents)").Scan(&count, &intents); err != nil || count != 256 || intents != count {
		t.Fatal(err, count, intents)
	}
	t.Logf("8 processes, %d orders, %d deduplicated writes", count, intents)
}

func TestWriterTurnCancellation(t *testing.T) {
	s := fixture(t, filepath.Join(t.TempDir(), "office"), roster(t))
	release, e := writer(t.Context(), s.dir)
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	r := issue("first", "research", "bob", "topic")
	r.Project = "site"
	_, e = s.Do(ctx, "alice", r)
	if !errors.Is(e, context.DeadlineExceeded) {
		release()
		t.Fatal(e)
	}
	// Reads do not need a seat in the write queue.
	ok(t, s, "supervisor", Request{Action: "recovery"})
	release()
	if ok(t, s, "alice", r).Replay {
		t.Fatal("cancelled job was written")
	}
}
