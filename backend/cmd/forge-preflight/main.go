// forge-preflight checks existing service credentials. It never provisions them.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"sync"
	"time"

	"github.com/google/uuid"
)

type config struct {
	project, worker, authority           string
	tasksRef, analyticsRef, storageRef   string
	panelRole, workerRole, analyticsRole string
	bucket, artifact, digest             string
	timeout                              time.Duration
}
type result struct {
	Check  string `json:"check"`
	Status string `json:"status"`
	Millis int64  `json:"elapsedMs"`
}
type report struct {
	OK      bool     `json:"ok"`
	Results []result `json:"results"`
}

var (
	segment       = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
	refPattern    = regexp.MustCompile(`^[a-z0-9]{20}$`)
	rolePattern   = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)
	digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func parse(argv []string, out io.Writer) (config, error) {
	var c config
	f := flag.NewFlagSet("forge-preflight", flag.ContinueOnError)
	// Don't reflect malformed flags or accidentally pasted credentials to stderr.
	f.SetOutput(io.Discard)
	f.StringVar(&c.tasksRef, "tasks-ref", "", "expected Tasks Supabase project ref")
	f.StringVar(&c.analyticsRef, "analytics-ref", "", "expected Analytics Supabase project ref")
	f.StringVar(&c.storageRef, "storage-ref", "", "expected Storage Supabase project ref")
	f.StringVar(&c.authority, "authority", "", "expected Tasks dataset UUID")
	f.StringVar(&c.project, "project", "", "expected Forge project")
	f.StringVar(&c.worker, "worker", "", "expected Worker ID")
	f.StringVar(&c.panelRole, "panel-role", "", "expected Tasks editor login")
	f.StringVar(&c.workerRole, "worker-role", "", "expected Tasks executor login")
	f.StringVar(&c.analyticsRole, "analytics-role", "", "expected Analytics producer login")
	f.StringVar(&c.bucket, "bucket", "", "expected private bucket")
	f.StringVar(&c.artifact, "artifact", "", "existing artifact ID")
	f.StringVar(&c.digest, "sha256", "", "expected lower-case SHA-256")
	f.DurationVar(&c.timeout, "timeout", 8*time.Second, "per-check deadline (100ms to 1m)")
	if err := f.Parse(argv); err != nil {
		if err == flag.ErrHelp {
			f.SetOutput(out)
			f.PrintDefaults()
		}
		return c, err
	}
	if f.NArg() != 0 || c.timeout < 100*time.Millisecond || c.timeout > time.Minute {
		return c, fmt.Errorf("invalid arguments")
	}
	return c, nil
}

func (c config) validTasks() bool {
	u, err := uuid.Parse(c.authority)
	return err == nil && u != uuid.Nil && u.String() == c.authority && segment.MatchString(c.project) && segment.MatchString(c.worker) &&
		refPattern.MatchString(c.tasksRef) && c.tasksRef != c.analyticsRef && c.panelRole != c.workerRole
}

// Checks are independent. Failure of an optional service must not hide a
// successful verification of another one. Output order is deterministic.
func (c config) run(ctx context.Context, env func(string) string, targets endpoints) report {
	checks := []struct {
		name string
		run  func(context.Context) string
	}{
		{"tasks.panel", func(ctx context.Context) string {
			return c.database(ctx, targets, env("FS_PANEL_DB"), c.panelRole, "panel")
		}},
		{"tasks.worker", func(ctx context.Context) string {
			return c.database(ctx, targets, env("FS_WORKER_DB"), c.workerRole, "worker")
		}},
		{"analytics", func(ctx context.Context) string {
			return c.database(ctx, targets, env("FS_ANALYTICS_DSN"), c.analyticsRole, "analytics")
		}},
		{"storage", func(ctx context.Context) string { return c.storage(ctx, targets, env) }},
	}
	r := report{OK: true, Results: make([]result, len(checks))}
	var wg sync.WaitGroup
	for i, test := range checks {
		wg.Go(func() {
			start := time.Now()
			child, cancel := context.WithTimeout(ctx, c.timeout)
			defer cancel()
			status := test.run(child)
			if child.Err() == context.DeadlineExceeded {
				status = "timeout"
			} else if child.Err() != nil {
				status = "cancelled"
			}
			r.Results[i] = result{test.name, status, time.Since(start).Milliseconds()}
		})
	}
	wg.Wait()
	for _, v := range r.Results {
		if v.Status != "ok" {
			r.OK = false
		}
	}
	return r
}

func cli(ctx context.Context, argv []string, out io.Writer) int {
	cfg, err := parse(argv, out)
	if err == flag.ErrHelp {
		return 0
	}
	if err != nil {
		fmt.Fprintln(out, `{"ok":false,"error":"invalid_arguments"}`)
		return 2
	}
	r := cfg.run(ctx, os.Getenv, endpoints{})
	if err := json.NewEncoder(out).Encode(r); err != nil || !r.OK {
		return 1
	}
	return 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	code := cli(ctx, os.Args[1:], os.Stdout)
	stop()
	os.Exit(code)
}
