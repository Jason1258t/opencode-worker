// Command forge-dispatch is the trusted Office process for the main and optional local projects.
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
	projectsOnly := flag.Bool("projects-only", false, "watch FS_PROJECTS_DIR without a primary project")
	pg := flag.Bool("postgres", false, "require PostgreSQL via FS_OFFICE_DB")
	flag.Parse()
	if flag.NArg() != 0 || !*projectsOnly && *dir == "" {
		return office.ErrInvalid
	}
	c, err := config.Load(*workerPath)
	if err != nil {
		return err
	}
	address, token := os.Getenv("FS_NATS_URL"), os.Getenv("FS_NATS_TOKEN")
	if _, err = exchange.Endpoint(address, token); err != nil {
		return err
	}
	if *projectsOnly {
		if *pg || *rosterPath != "" || *policyPath != "" || *dir != "" || len(c.Modules) != 0 || c.Tasks.Driver != "sqlite" {
			return office.ErrInvalid
		}
		return registry(ctx, c, os.Getenv("FS_PROJECTS_DIR"), address, token)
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
	h := host{
		address: address, token: token,
		journal: filepath.Join(c.Worker.DataDir, "delivery"),
		source:  dispatch.Socket{Config: c},
	}
	agent, err := dispatch.New(policy, roster, profile, h.journal, h.source, s)
	if err != nil {
		return err
	}
	return h.run(ctx, policy.Project, agent)
}

type host struct {
	address, token, journal string
	source                  dispatch.Source
}

func (h host) run(ctx context.Context, primary string, agent *dispatch.Dispatcher) error {
	if root, ok := os.LookupEnv("FS_PROJECTS_DIR"); ok {
		ctx, cancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			defer close(done)
			h.watch(ctx, root, primary, time.Second)
		}()
		defer func() { cancel(); <-done }()
	}
	return h.serve(ctx, primary, agent)
}

func (h host) serve(ctx context.Context, project string, agent *dispatch.Dispatcher) error {
	failures := 0
	for ctx.Err() == nil {
		start := time.Now()
		session(ctx, h.address, h.token, project, agent)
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
		fmt.Fprintln(os.Stderr, "forge-dispatch:", project, "broker unavailable, reconnecting")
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
	fmt.Fprintln(os.Stderr, "forge-dispatch: connected", project)
	ctx, stop := context.WithCancel(ctx)
	const wait = 30 * time.Second
	pollBudget := 20 * time.Second
	take := func() error {
		work, cancel := context.WithTimeout(ctx, wait)
		defer cancel()
		return bus.Take(work, "delivery", d)
	}
	if d.RemoteChain() {
		const processing = 90 * time.Second
		pollBudget = processing
		take = func() error {
			return bus.TakeWithTimeouts(ctx, "delivery", d, wait, processing)
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil && nc.IsConnected() {
			err := take()
			if err != nil && !errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
				fmt.Fprintln(os.Stderr, "forge-dispatch:", project, "delivery requires reconciliation")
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
		pass, cancel := context.WithTimeout(ctx, pollBudget)
		err := d.Poll(pass, bus)
		cancel()
		if err != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "forge-dispatch:", project, "check Worker, policy and outstanding receipts")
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

// A registry-only installation has no placeholder project, office or order
// authority. Prove the broker connection even when the registry is empty.
func registry(ctx context.Context, c config.Config, root, address, token string) error {
	if _, err := scan(root, ""); err != nil {
		return err
	}
	nc, err := exchange.Connect(address, token)
	if err != nil {
		return err
	}
	nc.Close()
	h := host{address: address, token: token, journal: filepath.Join(c.Worker.DataDir, "delivery"), source: dispatch.Socket{Config: c}}
	fmt.Fprintln(os.Stderr, "forge-dispatch: registry ready")
	h.watch(ctx, root, "", time.Second)
	return nil
}
