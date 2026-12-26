// Command forge-dispatch is the trusted Office process for one project.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"forge.local/dispatch"
	"forge.local/exchange"
	"forge.local/worker/config"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
	"forge.local/worker/strictjson"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "forge-dispatch: configuration, office or broker unavailable")
		os.Exit(1)
	}
}
func run(ctx context.Context) error {
	workerPath := flag.String("worker", "", "Worker YAML")
	rosterPath := flag.String("roster", "", "Office roster JSON")
	policyPath := flag.String("policy", "", "Dispatch policy JSON")
	dir := flag.String("dir", "", "Private office state directory")
	pg := flag.Bool("postgres", false, "require PostgreSQL via FS_OFFICE_DB")
	flag.Parse()
	if *dir == "" || flag.NArg() != 0 {
		return office.ErrInvalid
	}
	c, err := config.Load(*workerPath)
	if err != nil {
		return err
	}
	var roster office.Config
	var policy dispatch.Policy
	var profile delivery.Profile
	if err = strictjson.Read(*rosterPath, &roster); err != nil {
		return err
	}
	if err = strictjson.Read(*policyPath, &policy); err != nil {
		return err
	}
	for _, m := range c.Modules {
		if m.ID == "delivery" && m.Enabled {
			if err = strictjson.Read(m.ConfigFile, &profile); err != nil {
				return err
			}
		}
	}
	address, token := os.Getenv("FS_NATS_URL"), os.Getenv("FS_NATS_TOKEN")
	if _, err = exchange.Endpoint(address, token); err != nil {
		return err
	}
	var s *office.Store
	if *pg {
		if os.Getenv("FS_OFFICE_DB") == "" {
			return office.ErrInvalid
		}
		setup, cancel := context.WithTimeout(ctx, 10*time.Second)
		s, err = office.OpenPostgres(setup, *dir, roster, os.Getenv("FS_OFFICE_DB"))
		cancel()
	} else {
		s, err = office.Open(*dir, roster)
	}
	if err != nil {
		return err
	}
	defer s.Close()
	agent, err := dispatch.New(policy, roster, profile, filepath.Join(c.Worker.DataDir, "delivery"), dispatch.Socket{Config: c}, s)
	if err != nil {
		return err
	}
	failures := 0
	for ctx.Err() == nil {
		start := time.Now()
		session(ctx, address, token, policy.Project, agent)
		if ctx.Err() != nil {
			return nil
		}
		if time.Since(start) > time.Minute {
			failures = 0
		}
		failures++
		if failures >= 6 {
			return exchange.ErrUncertain
		}
		fmt.Fprintln(os.Stderr, "forge-dispatch: broker unavailable, reconnecting")
		select {
		case <-ctx.Done():
		case <-time.After(time.Second << (failures - 1)):
		}
	}
	return nil
}
func session(ctx context.Context, address, token, project string, d *dispatch.Dispatcher) {
	nc, err := exchange.Connect(address, token)
	if err != nil {
		return
	}
	defer nc.Close()
	initCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	bus, err := exchange.Open(initCtx, nc, project, "delivery")
	cancel()
	if err != nil {
		return
	}
	fmt.Fprintln(os.Stderr, "forge-dispatch: connected")
	ctx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil && nc.IsConnected() {
			work, cancel := context.WithTimeout(ctx, 30*time.Second)
			err := bus.Take(work, "delivery", d)
			cancel()
			if err != nil && !errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
				fmt.Fprintln(os.Stderr, "forge-dispatch: delivery requires reconciliation")
				select {
				case <-ctx.Done():
				case <-time.After(time.Second):
				}
			}
		}
	}()
	defer func() { stop(); <-done }()
	delay := time.Second
	for ctx.Err() == nil && nc.IsConnected() {
		pass, cancel := context.WithTimeout(ctx, 20*time.Second)
		err := d.Poll(pass, bus)
		cancel()
		if err != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "forge-dispatch: check Worker, policy and outstanding receipts")
			delay = min(delay*2, 15*time.Second)
		} else {
			delay = time.Second
		}
		select {
		case <-ctx.Done():
		case <-done:
			return
		case <-time.After(delay):
		}
	}
}
