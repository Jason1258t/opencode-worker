// Command forge-office is a local operator utility. Do not expose it directly
// to an agent, because the operator selects both the policy and the identity.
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
	"time"

	"forge.local/worker/office"
)

func decode(in io.Reader, into any, limit int64) error {
	data, err := io.ReadAll(io.LimitReader(in, limit+1))
	if err != nil || int64(len(data)) > limit {
		return office.ErrInvalid
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(into) != nil || d.Decode(&struct{}{}) != io.EOF {
		return office.ErrInvalid
	}
	return nil
}

func run(args []string, in io.Reader, out io.Writer) error {
	flags := flag.NewFlagSet("forge-office", flag.ContinueOnError)
	dir := flags.String("dir", "", "private office directory")
	cfg := flags.String("config", "", "operator roster JSON")
	actor := flags.String("actor", "", "operator-selected agent ID")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *dir == "" || *actor == "" || *cfg == "" {
		return office.ErrInvalid
	}
	f, err := os.Open(*cfg)
	if err != nil {
		return err
	}
	defer f.Close()
	var settings office.Config
	if err = decode(f, &settings, 1<<20); err != nil {
		return err
	}
	var req office.Request
	if err = decode(in, &req, 64<<10); err != nil {
		return err
	}
	store, err := office.Open(*dir, settings)
	if err != nil {
		return err
	}
	defer store.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	result, err := store.Do(ctx, *actor, req)
	if err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(result)
}
func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
