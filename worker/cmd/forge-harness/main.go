// Run one trusted agent CLI through a disposable, connection-bound local relay.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"forge.local/analytics"
	"forge.local/gateway"
	"forge.local/worker/harness"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
func run() error {
	path := flag.String("db", "", "connection library path")
	catalog := flag.Bool("require-catalog", false, "require catalog confirmation for saved route before launch")
	profile := flag.String("route", "", "saved operator route ID")
	routes := flag.String("connection", "", "ordered comma-separated connection IDs")
	id := flag.String("harness", "", "opencode | deepseek | claude-code | codex")
	fallback := flag.Bool("fallback-on-limit", false, "allow the first request to move to a compatible route after HTTP 429")
	isolate := flag.Bool("isolate", false, "require OS isolation for the CLI (Linux with bubblewrap or macOS, supported executables only)")
	binary := flag.String("binary", "", "absolute CLI path override")
	dir := flag.String("dir", ".", "trusted workspace")
	analyticsPath := flag.String("analytics", "", "optional local analytics database")
	summary := flag.String("summary", "", "optional atomic panel summary path")
	origin := flag.String("origin", "live", "live | demo | benchmark")
	timeout := flag.Duration("timeout", 10*time.Minute, "whole session deadline")
	budget := flag.Int64("max-calls", 20, "maximum upstream POST requests")
	skill := flag.String("instructions", "", "trusted instructions file outside project")
	flag.Parse()
	set := map[string]bool{}
	flag.Visit(func(f *flag.Flag) { set[f.Name] = true })
	if *catalog && *profile == "" {
		return errors.New("-require-catalog requires -route")
	}
	if set["route"] && (*profile == "" || set["connection"] || set["harness"] || set["fallback-on-limit"]) {
		return errors.New("-route requires a saved ID and excludes -connection, -harness and -fallback-on-limit")
	}
	if *path == "" || (*profile == "" && (*routes == "" || *id == "")) || flag.NArg() != 0 || *timeout <= 0 || *budget < 1 || (*origin != "live" && *origin != "demo" && *origin != "benchmark") || *summary != "" && *analyticsPath == "" {
		return errors.New("usage: forge-harness -db PATH (-route ID | -connection ID -harness NAME) [options] < task.txt")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	started := time.Now()
	lib, err := gateway.Open(*path)
	if err != nil {
		return err
	}
	defer lib.Close()
	var plan []gateway.Connection
	if *profile != "" {
		route, selected, e := lib.ResolveRoute(ctx, *profile)
		if e != nil {
			return e
		}
		deadline := time.Duration(route.TimeoutSeconds) * time.Second
		if set["timeout"] && *timeout > deadline || set["max-calls"] && *budget > route.MaxCalls {
			return errors.New("cannot exceed saved route limits")
		}
		if !set["timeout"] {
			*timeout = deadline
		}
		if !set["max-calls"] {
			*budget = route.MaxCalls
		}
		*id = route.Harness
		plan = selected
		if *catalog {
			probeCtx, cancel := context.WithDeadline(ctx, started.Add(*timeout))
			plan, e = lib.ListedPlan(probeCtx, route)
			cancel()
			if e != nil {
				return e
			}
		}
	} else {
		c, err := lib.Select(ctx, *id, strings.Split(*routes, ","))
		if err != nil {
			return err
		}
		plan = []gateway.Connection{c}
		if *fallback {
			found := false
			for _, candidate := range strings.Split(*routes, ",") {
				if candidate == c.ID {
					found = true
					continue
				}
				if !found {
					continue
				}
				next, e := lib.Get(ctx, candidate)
				if e != nil {
					return e
				}
				if !next.Enabled || next.Format != c.Format {
					continue
				}
				if next, e = lib.Select(ctx, *id, []string{candidate}); e == nil {
					plan = append(plan, next)
				}
			}
		}

	}
	c := plan[0]
	ctx, cancel := context.WithDeadline(ctx, started.Add(*timeout))
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}
	var stats *analytics.Store
	if *analyticsPath != "" {
		if *analyticsPath == *summary || *path == *summary || *analyticsPath == *path {
			return errors.New("separate library, analytics and summary paths required")
		}
		stats, err = analytics.Open(*analyticsPath)
		if err != nil {
			return err
		}
		defer stats.Close()
	}
	read := func(r io.Reader) (string, error) {
		type result struct {
			data []byte
			err  error
		}
		ch := make(chan result, 1)
		go func() {
			b, e := io.ReadAll(io.LimitReader(r, (1<<20)+1))
			ch <- result{b, e}
		}()
		var b []byte
		var e error
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case res := <-ch:
			b, e = res.data, res.err
		}
		if e != nil || len(b) > 1<<20 || strings.TrimSpace(string(b)) == "" {
			return "", errors.New("expected nonempty input of at most 1 MiB")
		}
		return string(b), nil
	}
	prompt, err := read(os.Stdin)
	if err != nil {
		return err
	}
	if *skill != "" {
		f, e := os.Open(*skill)
		if e != nil {
			return e
		}
		instructions, e := read(f)
		f.Close()
		if e != nil {
			return e
		}
		prompt = instructions + "\n\n--- TASK ---\n" + prompt
	}
	observe := func(o gateway.Observation) {
		// The relay permanently blocks this session after an uncertain
		// response. Don't let a retrying CLI hold the slot or report success.
		if o.Outcome == "unknown" {
			defer cancel()
		}
		if o.Outcome != "success" {
			fmt.Fprintf(os.Stderr, "gateway call %s outcome=%s http=%d\n", o.CallID, o.Outcome, o.HTTPStatus)
		}
		// Record even a cancelled or truncated call, independently of analytics.
		saveCtx, cancelSave := context.WithTimeout(context.Background(), 2*time.Second)
		if e := lib.RecordInference(saveCtx, *id, o); e != nil {
			fmt.Fprintln(os.Stderr, "gateway observation not saved")
		}
		cancelSave()
		if stats == nil {
			return
		}
		recordCtx, finish := context.WithTimeout(context.Background(), 2*time.Second)
		defer finish()
		event := analytics.Event{ID: "req-" + o.RequestID, Origin: *origin, Model: c.Model, Harness: *id, Kind: "request", RequestID: o.RequestID}
		request := event
		event.Model = o.Model
		event.ID = "call-" + o.CallID
		event.Kind = "call"
		event.CallID = o.CallID
		event.Outcome = o.Outcome
		event.TTFTMs = o.TTFTMs
		event.OutputTokens = o.OutputTokens
		if e := stats.RecordBatch(recordCtx, request, event); e != nil {
			fmt.Fprintln(os.Stderr, "analytics call not saved")
		}
	}
	relay, err := gateway.StartRoutes(ctx, plan, *budget, observe)
	if err != nil {
		return err
	}
	cfg := harness.Config{Isolate: *isolate, ID: *id, Binary: *binary, Dir: *dir, Model: c.Model, Format: c.Format, BaseURL: relay.BaseURL, APIKey: relay.Token}
	err = harness.Run(ctx, cfg, prompt, os.Stdout, os.Stderr)
	relay.Close()
	if err == nil {
		err = ctx.Err()
	}
	if stats != nil && *summary != "" {
		if e := stats.Export(context.Background(), *summary); e != nil {
			fmt.Fprintln(os.Stderr, "analytics export failed")
		}
	}
	return err
}
