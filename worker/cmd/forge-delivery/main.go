// Command forge-delivery is an offline operator CLI. Its inputs and state must
// be supplied by the trusted local owner, never by a contractor process.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"forge.local/worker/delivery"
)

const usage = `forge-delivery accept|reject -state DIR -profile FILE -order FILE -actor NAME -package FILE -reason TEXT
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

func decode(path string, dst any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	const max = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return err
	}
	if len(data) > max {
		return errors.New("JSON input exceeds 64 KiB")
	}
	if !utf8.Valid(data) {
		return errors.New("invalid UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(dst); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("expected a single JSON document")
	}
	return uniqueKeys(json.NewDecoder(bytes.NewReader(data)))
}

// encoding/json normally accepts duplicate keys and matches fields without
// regard to case. Reject ambiguous instructions before use.
func uniqueKeys(d *json.Decoder) error {
	value, err := d.Token()
	if err != nil {
		return err
	}
	if value != json.Delim('{') && value != json.Delim('[') {
		return nil
	}
	seen := map[string]bool{}
	for d.More() {
		if value == json.Delim('{') {
			tok, err := d.Token()
			if err != nil {
				return err
			}
			key := strings.ToLower(tok.(string))
			if seen[key] {
				return errors.New("duplicate JSON field")
			}
			seen[key] = true
		}
		if err := uniqueKeys(d); err != nil {
			return err
		}
	}
	_, err = d.Token()
	return err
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
		if err = decode(profile, &p); err != nil {
			fmt.Fprintln(diagnostic, err)
			return 2
		}
	}
	switch args[0] {
	case "accept", "reject":
		var o delivery.AcceptanceOrder
		if err = decode(order, &o); err != nil {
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
		if err = decode(order, &o); err != nil {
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
