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
	id := flag.String("id", "", "connection ID")
	key := flag.String("key", "", "idempotency key (not a credential)")
	var f gateway.Fields
	flag.StringVar(&f.Name, "name", "", "display name")
	flag.StringVar(&f.Format, "format", "", "openai-chat | openai-responses | anthropic-messages")
	flag.StringVar(&f.BaseURL, "url", "", "API base URL")
	flag.StringVar(&f.Model, "model", "", "upstream model ID")
	flag.StringVar(&f.KeyRef, "key-ref", "", "env:NAME, also set NAME_BASE_URL")
	flag.BoolVar(&f.Enabled, "enabled", false, "allow selection")
	flag.Int64Var(&f.Revision, "revision", 0, "expected revision (0 for creation)")
	flag.Parse()
	if flag.NArg() != 1 || *path == "" {
		return errors.New("usage: forge-connections -db PATH [options] list|save|test|enable|disable|delete")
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
