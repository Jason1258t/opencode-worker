package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"forge.local/worker/browser"
)

func run() error {
	var c browser.Config
	flag.StringVar(&c.Chrome, "chrome", "", "absolute Chrome executable")
	flag.StringVar(&c.URL, "url", "", "trusted http://127.0.0.1:PORT/path")
	flag.StringVar(&c.Selector, "ready", "body", "CSS selector of a rendered readiness marker")
	flag.DurationVar(&c.Timeout, "timeout", 15*time.Second, "capture deadline")
	dest := flag.String("output", "", "new PNG file (optional)")
	flag.Parse()
	if flag.NArg() != 0 {
		return errors.New("unexpected arguments")
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	data, receipt, err := browser.Capture(ctx, c)
	if err != nil {
		return err
	}
	if *dest != "" {
		f, e := os.OpenFile(*dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		_, e = f.Write(data)
		if e = errors.Join(e, f.Close()); e != nil {
			return e
		}
	}
	return json.NewEncoder(os.Stdout).Encode(receipt)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
