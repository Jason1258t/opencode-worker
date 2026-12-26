// Command forge-researchd publishes office orders and consumes the research
// inbox for one project. All diagnostic text is independent of request data.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"forge.local/exchange"
	"forge.local/research"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, "forge-researchd: check operator files, office and broker configuration")
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	var files research.Files
	flags := flag.NewFlagSet("forge-researchd", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&files.Dir, "dir", "", "private office state directory")
	flags.StringVar(&files.Roster, "roster", "", "office roster JSON")
	flags.StringVar(&files.Plan, "plan", "", "operator research plan JSON")
	flags.StringVar(&files.Project, "project", "", "exchange project ID")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			flags.SetOutput(os.Stdout)
			flags.PrintDefaults()
		}
		return err
	}
	if flags.NArg() != 0 || files.Project == "" || files.Project[0] < 'a' || files.Project[0] > 'z' {
		return research.ErrPlan
	}
	token := os.Getenv("FS_NATS_TOKEN")
	address, err := exchange.Endpoint(os.Getenv("FS_NATS_URL"), token)
	if err != nil {
		return err
	}
	if err = files.Check(); err != nil {
		return err
	}
	for failures := 0; ctx.Err() == nil; {
		start := time.Now()
		session(ctx, files, address, token)
		if ctx.Err() != nil {
			break
		}
		if time.Since(start) > time.Minute {
			failures = 0
		}
		failures++
		if failures >= 6 {
			return exchange.ErrUncertain
		}
		fmt.Fprintln(os.Stderr, "forge-researchd: reconnecting to broker")
		select {
		case <-ctx.Done():
		case <-time.After(time.Second << (failures - 1)):
		}
	}
	return nil
}

type consumer struct{ research.Files }

var errRenewPull = errors.New("insufficient time left on the pull")

// An idle pull shares its deadline with the subsequent search. Leave the
// message pending if a fresh pull would give the adapter its full budget.
func (c consumer) Ready(ctx context.Context, msg exchange.Order) error {
	if err := c.Files.Ready(ctx, msg); err != nil {
		return err
	}
	if end, ok := ctx.Deadline(); ok && end.Before(msg.Deadline) && time.Until(end) < 12*time.Second {
		return errRenewPull
	}
	return nil
}

func session(ctx context.Context, files research.Files, address, token string) {
	nc, err := exchange.Connect(address, token)
	if err != nil {
		return
	}
	defer nc.Close()
	setup, cancel := context.WithTimeout(ctx, 8*time.Second)
	bus, err := exchange.Open(setup, nc, files.Project, research.Department)
	cancel()
	if err != nil {
		return
	}
	fmt.Fprintln(os.Stderr, "forge-researchd: connected")
	ctx, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil && nc.IsConnected() {
			work, cancel := context.WithTimeout(ctx, 30*time.Second)
			err := bus.Take(work, research.Department, consumer{files})
			cancel()
			if ctx.Err() != nil || err == nil || err == context.DeadlineExceeded || errors.Is(err, errRenewPull) {
				continue
			}
			fmt.Fprintln(os.Stderr, "forge-researchd: check authority and reconcile the original order")
			select {
			case <-ctx.Done():
			case <-time.After(time.Second):
			}
		}
	}()
	defer func() { stop(); <-done }()
	delay := time.Second
	for ctx.Err() == nil && nc.IsConnected() {
		work, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := files.Poll(work, bus)
		cancel()
		if err != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "forge-researchd: check office, plan and pending receipts")
			delay = min(15*time.Second, delay*2)
		} else {
			delay = time.Second
		}
		select {
		case <-done:
			return
		case <-ctx.Done():
		case <-time.After(delay):
		}
	}
}
