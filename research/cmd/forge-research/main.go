// Command forge-research serves one order using an operator-owned local plan.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"forge.local/research"
	"forge.local/worker/office"
)

func run(ctx context.Context, args []string, out io.Writer) error {
	flags := flag.NewFlagSet("forge-research", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	dir := flags.String("dir", "", "office state directory")
	roster := flags.String("roster", "", "office roster file")
	plan := flags.String("plan", "", "operator research plan")
	project := flags.String("project", "", "project ID")
	subject := flags.String("subject", "", "approved subject")
	order := flags.String("order", "", "research order ID")
	if flags.Parse(args) != nil || flags.NArg() != 0 || *order == "" || *subject == "" {
		return research.ErrPlan
	}
	files := research.Files{Dir: *dir, Roster: *roster, Plan: *plan, Project: *project}
	p, members, err := files.Load()
	if err != nil {
		return err
	}
	store, err := office.Open(*dir, members)
	if err != nil {
		return err
	}
	defer store.Close()
	result, err := research.Run(ctx, store, p, *project, *subject, *order)
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(result)
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil {
		// Network and parse errors may contain the query or untrusted data.
		switch {
		case errors.Is(err, research.ErrPlan):
			fmt.Fprintln(os.Stderr, "forge-research: check -dir -roster -plan -project -subject -order and operator permissions")
		case errors.Is(err, research.ErrSearch):
			fmt.Fprintln(os.Stderr, "forge-research: search unconfirmed, reconcile the original order")
		default:
			fmt.Fprintln(os.Stderr, "forge-research: no confirmed result, check the original office order")
		}
		os.Exit(1)
	}
}
