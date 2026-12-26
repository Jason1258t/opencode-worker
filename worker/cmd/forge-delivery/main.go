// Command forge-delivery is an operator CLI. Its inputs and state must
// be supplied by the trusted local owner, never by a contractor process.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"forge.local/worker/delivery"
	"forge.local/worker/gitremote"
	"forge.local/worker/strictjson"
)

const usage = `forge-delivery check-github -access ID -repository HTTPS_URL -base BRANCH [-expect SHA]
forge-delivery accept|reject -state DIR -profile FILE -order FILE -actor NAME -package FILE -reason TEXT
forge-delivery deliver -state DIR -profile FILE -order FILE -actor NAME -package FILE
forge-delivery reconcile -state DIR -profile FILE -order FILE -actor NAME
forge-delivery status -state DIR -project ID -acceptance ID
For remote release add -release-endpoint URL [-release-token-env NAME] to deliver and reconcile.`

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	code := run(ctx, os.Args[1:], os.Stdout, os.Stderr)
	cancel()
	os.Exit(code)
}

type receipt struct {
	OperationID string `json:"operationId"`
	Kind        string `json:"kind"`
	Status      string `json:"status"`
	Evidence    string `json:"evidence,omitempty"`
}

func printRecord(out io.Writer, r delivery.Record) error {
	v := struct {
		delivery.Record
		Receipts []receipt `json:"receipts"`
	}{r, make([]receipt, len(r.Receipts))}
	for i, item := range r.Receipts {
		v.Receipts[i] = receipt(item)
	}
	return json.NewEncoder(out).Encode(v)
}

func run(ctx context.Context, args []string, out, diagnostic io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(diagnostic, usage)
		return 2
	}
	if args[0] == "--help" || args[0] == "-h" {
		fmt.Fprintln(out, usage)
		return 0
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(diagnostic)
	flags.Usage = func() { fmt.Fprintln(diagnostic, usage) }
	var state, profile, order, actor, path, reason, project, acceptance string
	var endpoint, tokenEnv string
	if args[0] == "check-github" {
		id := flags.String("access", "", "GitHub App access ID")
		repo := flags.String("repository", "", "exact HTTPS repository URL from the operator policy")
		base := flags.String("base", "", "branch to inspect")
		expect := flags.String("expect", "", "optional pinned base commit")
		if err := flags.Parse(args[1:]); err == flag.ErrHelp {
			return 0
		} else if err != nil || flags.NArg() != 0 || *id == "" || *repo == "" || *base == "" {
			return 2
		}
		check, err := gitremote.CheckApp(ctx, *id, *repo, *base, *expect)
		if err != nil {
			fmt.Fprintln(diagnostic, err)
			return 1
		}
		if json.NewEncoder(out).Encode(check) != nil {
			return 1
		}
		return 0
	}
	flags.StringVar(&state, "state", "", "private journal directory")
	switch args[0] {
	case "status":
		flags.StringVar(&project, "project", "", "project ID")
		flags.StringVar(&acceptance, "acceptance", "", "acceptance order ID")
	case "accept", "reject", "deliver", "reconcile":
		flags.StringVar(&profile, "profile", "", "profile JSON")
		flags.StringVar(&order, "order", "", "order JSON")
		flags.StringVar(&actor, "actor", "", "local role")
		if args[0] != "reconcile" {
			flags.StringVar(&path, "package", "", "package path")
		}
		if args[0] == "accept" || args[0] == "reject" {
			flags.StringVar(&reason, "reason", "", "review reason")
		} else {
			flags.StringVar(&endpoint, "release-endpoint", "", "trusted release service URL")
			flags.StringVar(&tokenEnv, "release-token-env", "", "name of release token variable")
		}
	default:
		flags.Usage()
		return 2
	}
	if err := flags.Parse(args[1:]); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return 2
	}
	if state == "" || flags.NArg() != 0 {
		flags.Usage()
		return 2
	}
	service := delivery.Service{StateDir: state, Adapters: delivery.LocalAdapters()}
	var p delivery.Profile
	var result delivery.Record
	var err error
	if args[0] != "status" {
		if err = strictjson.Read(profile, &p); err != nil {
			fmt.Fprintln(diagnostic, err)
			return 2
		}
	}
	switch args[0] {
	case "accept", "reject":
		var o delivery.AcceptanceOrder
		if err = strictjson.Read(order, &o); err != nil {
			fmt.Fprintln(diagnostic, err)
			return 2
		}
		result, err = service.Review(p, o, actor, path, args[0] == "accept", reason)
	case "deliver", "reconcile":
		if err = configureRelease(service, p, endpoint, tokenEnv); err != nil {
			fmt.Fprintln(diagnostic, err)
			return 4
		}
		var o delivery.DeliveryOrder
		if err = strictjson.Read(order, &o); err != nil {
			fmt.Fprintln(diagnostic, err)
			return 2
		}
		if args[0] == "deliver" {
			result, err = service.Deliver(ctx, p, o, actor, path)
		} else {
			result, err = service.Reconcile(ctx, p, o, actor)
		}
	case "status":
		result, err = service.Status(project, acceptance)
	}
	if result.Decision.Order.ID != "" {
		if writeErr := printRecord(out, result); writeErr != nil {
			fmt.Fprintln(diagnostic, writeErr)
			return 1
		}
	}
	if err == nil {
		return 0
	}
	fmt.Fprintln(diagnostic, err)
	switch {
	case errors.Is(err, delivery.ErrDenied):
		return 4
	case errors.Is(err, delivery.ErrConflict), errors.Is(err, delivery.ErrDigest):
		return 5
	case errors.Is(err, delivery.ErrUnknown):
		return 6
	default:
		return 1
	}
}

// Validate the operator's opt-in before any earlier local step can run.
func configureRelease(s delivery.Service, p delivery.Profile, endpoint, tokenEnv string) error {
	var remoteTarget string
	for _, step := range p.Steps {
		if step.Kind == "release" && strings.Contains(step.Target, "://") {
			remoteTarget = step.Target
		}
	}
	if endpoint != remoteTarget {
		return errors.New("release URL must match explicit -release-endpoint")
	}
	if endpoint == "" && tokenEnv == "" {
		return nil
	}
	token := ""
	if tokenEnv != "" {
		token = os.Getenv(tokenEnv)
		if token == "" {
			return errors.New("release credential unavailable")
		}
	}
	remote, err := delivery.NewHTTPRelease(endpoint, token)
	if err != nil {
		return err
	}
	s.Adapters["release"] = remote
	return nil
}
