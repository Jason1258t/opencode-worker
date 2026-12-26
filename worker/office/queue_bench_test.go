package office

import (
	"fmt"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"
)

// Each writer uses an independent connection to the same on-disk database.
// No retry outside the configured busy timeout. Count committed orders after
// reopening so that a fast but lossy implementation cannot pass.
func BenchmarkOrderQueue(b *testing.B) {
	for _, writers := range []int{1, 4, 8} {
		b.Run(fmt.Sprintf("writers-%d", writers), func(b *testing.B) {
			dir := filepath.Join(b.TempDir(), "office")
			members := map[string]Member{"bob": {Role: "staff", Department: "docs"}}
			for i := range writers {
				members[fmt.Sprintf("a%d", i)] = Member{Role: "staff", Department: "docs"}
			}
			cfg := Config{Projects: map[string]map[string]Member{"site": members}}
			stores := make([]*Store, writers)
			for i := range stores {
				s, e := Open(dir, cfg)
				if e != nil {
					b.Fatal(e)
				}
				stores[i] = s
			}
			latencies := make([]time.Duration, b.N)
			failed := make([]error, b.N)
			var group sync.WaitGroup
			start := make(chan struct{})
			for i, s := range stores {
				group.Add(1)
				go func(client OrderService) {
					defer group.Done()
					actor := fmt.Sprintf("a%d", i)
					<-start
					for j := i; j < b.N; j += writers {
						req := issue(fmt.Sprintf("ord%d", j), "research", "bob", "topic")
						req.Project = "site"
						now := time.Now()
						_, failed[j] = client.Do(b.Context(), actor, req)
						latencies[j] = time.Since(now)
					}
				}(s)
			}
			b.ResetTimer()
			begin := time.Now()
			close(start)
			group.Wait()
			elapsed := time.Since(begin)
			b.StopTimer()
			for _, s := range stores {
				if e := s.Close(); e != nil {
					b.Fatal(e)
				}
			}
			check, e := Open(dir, cfg)
			if e != nil {
				b.Fatal(e)
			}
			defer check.Close()
			var count, intents int
			if e = check.db.QueryRow("select (select count(*) from orders),(select count(*) from intents)").Scan(&count, &intents); e != nil {
				b.Fatal(e)
			}
			for _, err := range failed {
				if err != nil {
					b.Fatalf("%d/%d committed: %v", count, b.N, err)
				}
			}
			if count != b.N || intents != b.N {
				b.Fatalf("lost orders or intents: %d/%d expected %d", count, intents, b.N)
			}
			sort.Slice(latencies, func(i, j int) bool { return latencies[i] < latencies[j] })
			b.ReportMetric(float64(count)/elapsed.Seconds(), "orders/s")
			for _, p := range []int{50, 95, 99, 100} {
				b.ReportMetric(float64(latencies[(len(latencies)*p-1)/100].Microseconds())/1000, fmt.Sprintf("p%d-ms", p))
			}
		})
	}
}
