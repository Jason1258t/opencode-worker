// Manage a local model library without a web application.
package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"forge.local/gateway"
	"os"
	"strings"
	"time"
)

func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
func run() error {
	path := flag.String("db", "", "private library SQLite path")
	id := flag.String("id", "", "connection or route ID")
	key := flag.String("key", "", "idempotency key (not a credential)")
	var f gateway.Fields
	flag.StringVar(&f.Name, "name", "", "display name")
	flag.StringVar(&f.Format, "format", "", "openai-chat | openai-responses | anthropic-messages")
	flag.StringVar(&f.BaseURL, "url", "", "API base URL")
	flag.StringVar(&f.Model, "model", "", "upstream model ID")
	flag.StringVar(&f.KeyRef, "key-ref", "", "env:NAME, set NAME_BASE_URL and one of NAME or NAME_FILE")
	flag.BoolVar(&f.Enabled, "enabled", false, "allow selection")
	flag.Int64Var(&f.Revision, "revision", 0, "expected revision (0 for creation)")
	var route gateway.Route
	flag.StringVar(&route.Harness, "harness", "", "route CLI")
	ids := flag.String("connections", "", "ordered connection IDs separated by commas")
	flag.BoolVar(&route.FallbackOnLimit, "fallback-on-limit", false, "allow compatible fallback on initial HTTP 429")
	flag.Int64Var(&route.MaxCalls, "max-calls", 20, "maximum upstream POST requests per session")
	timeout := flag.Duration("timeout", 10*time.Minute, "session deadline (whole seconds)")
	flag.Parse()
	if flag.NArg() != 1 || *path == "" {
		return errors.New("usage: forge-connections -db PATH [options] list|save|test|enable|disable|delete|routes|route-preview|route-save|route-delete")
	}
	l, e := gateway.Open(*path)
	if e != nil {
		return e
	}
	defer l.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var out any
	action := flag.Arg(0)
	switch action {
	case "route-preview":
		r, plan, err := l.ResolveRoute(ctx, *id)
		if err != nil {
			return err
		}
		ids := make([]string, 0, len(plan))
		for _, c := range plan {
			ids = append(ids, c.ID)
		}
		out = struct {
			ID            string   `json:"id"`
			Revision      int64    `json:"revision"`
			Harness       string   `json:"harness"`
			Selected      string   `json:"selected"`
			FallbackOn429 []string `json:"fallbackOn429"`
		}{r.ID, r.Revision, r.Harness, ids[0], ids[1:]}
	case "routes":
		out, e = l.Routes(ctx)
	case "route-save", "route-delete":
		if *timeout < time.Second || *timeout > 24*time.Hour || *timeout%time.Second != 0 {
			return errors.New("route timeout must be whole seconds from 1s through 24h")
		}
		route.ID = *id
		route.Revision = f.Revision
		route.Connections = strings.Split(*ids, ",")
		route.TimeoutSeconds = int(*timeout / time.Second)
		if *key == "" {
			*key = rand.Text()
			fmt.Fprintln(os.Stderr, "operation", *key)
		}
		out, e = l.ChangeRoute(ctx, "cli", *key, route, action == "route-delete")
	case "list":
		out, e = l.List(ctx)
	case "test":
		c, err := l.Get(ctx, *id)
		if err != nil {
			return err
		}
		if f.Revision == 0 {
			f.Revision = c.Revision
		}
		p, err := l.Test(ctx, *id, f.Revision)
		if err != nil {
			return err
		}
		if err = json.NewEncoder(os.Stdout).Encode(p); err != nil {
			return err
		}
		if !p.OK {
			return errors.New("catalog did not confirm the requested model")
		}
		return nil
	case "enable", "disable", "save", "delete":
		if *key == "" {
			*key = rand.Text()
			fmt.Fprintln(os.Stderr, "operation", *key)
		}
		if action == "enable" || action == "disable" {
			c, err := l.Get(ctx, *id)
			if err != nil {
				return err
			}
			rev := f.Revision
			f = c.Fields
			f.Enabled = action == "enable"
			f.Revision = rev
		}
		out, e = l.Change(ctx, "cli", *key, *id, f, action == "delete")
	default:
		return errors.New("unknown operation")
	}
	if e != nil {
		return e
	}
	return json.NewEncoder(os.Stdout).Encode(out)
}
