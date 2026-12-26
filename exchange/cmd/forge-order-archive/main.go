// Command forge-order-archive consumes reporting events, never work orders.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"forge.local/exchange"
	"forge.local/exchange/archive"
	"github.com/nats-io/nats.go"
)

type config struct {
	project, dsn, url, token string
	ttl, interval            time.Duration
	once                     bool
}

var (
	errFlags  = errors.New("invalid arguments or missing credentials, use -help")
	errBroker = errors.New("invalid broker endpoint or missing authentication")
	projectID = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}$`)
	envName   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

func parse(args []string, out io.Writer, env func(string) string) (config, error) {
	var c config
	f := flag.NewFlagSet("forge-order-archive", flag.ContinueOnError)
	f.SetOutput(io.Discard) // Never echo malformed or accidentally pasted credentials.
	f.StringVar(&c.project, "project", "", "exchange project ID")
	f.DurationVar(&c.ttl, "ttl", 48*time.Hour, "report retention (0 uses 48h)")
	f.DurationVar(&c.interval, "prune-interval", 5*time.Minute, "time between pruning passes (minimum 100ms)")
	f.BoolVar(&c.once, "once", false, "prune and confirm one event within 5s after startup")
	dsn := f.String("dsn-env", "FS_ORDER_ARCHIVE_DSN", "reporting database DSN variable name")
	addr := f.String("nats-url-env", "FS_NATS_URL", "single NATS endpoint variable name")
	auth := f.String("nats-token-env", "", "NATS token variable name (required outside loopback)")
	if e := f.Parse(args); e != nil {
		if errors.Is(e, flag.ErrHelp) {
			f.SetOutput(out)
			f.PrintDefaults()
			return config{}, flag.ErrHelp
		}
		return config{}, errFlags
	}
	supplied := false
	f.Visit(func(v *flag.Flag) {
		if v.Name == "nats-token-env" {
			supplied = true
		}
	})
	if f.NArg() != 0 || !projectID.MatchString(c.project) || c.ttl < 0 || c.ttl > 365*24*time.Hour || c.interval < 100*time.Millisecond ||
		!envName.MatchString(*dsn) || !envName.MatchString(*addr) || *dsn == *addr {
		return config{}, errFlags
	}
	if supplied {
		if !envName.MatchString(*auth) || *auth == *dsn || *auth == *addr {
			return config{}, errFlags
		}
		c.token = env(*auth)
		if c.token == "" || strings.ContainsAny(c.token, " \t\r\n\x00") {
			return config{}, errFlags
		}
	}
	c.dsn, c.url = env(*dsn), env(*addr)
	if strings.TrimSpace(c.dsn) == "" {
		return config{}, errFlags
	}
	u, e := url.Parse(c.url)
	if e != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || strings.ContainsAny(c.url, ",%?#\\ \r\n\t") {
		return config{}, errBroker
	}
	port, e := strconv.ParseUint(u.Port(), 10, 16)
	if e != nil || port == 0 {
		return config{}, errBroker
	}
	local := net.ParseIP(u.Hostname()).IsLoopback()
	if !(u.Scheme == "nats" && local || u.Scheme == "tls" && (local || c.token != "")) {
		return config{}, errBroker
	}
	// Reconstruct a single canonical address, never a NATS server list.
	c.url = u.Scheme + "://" + net.JoinHostPort(u.Hostname(), strconv.FormatUint(port, 10))
	return c, nil
}

func connect(ctx context.Context, c config) (*session, error) {
	store, e := archive.Open(ctx, c.dsn, c.ttl)
	if e != nil {
		return nil, e
	}
	opts := []nats.Option{nats.NoReconnect(), nats.IgnoreDiscoveredServers(), nats.Timeout(3 * time.Second),
		nats.ErrorHandler(func(*nats.Conn, *nats.Subscription, error) {})}
	if strings.HasPrefix(c.url, "tls://") {
		opts = append(opts, nats.Secure(&tls.Config{MinVersion: tls.VersionTLS12}))
	}
	if c.token != "" {
		opts = append(opts, nats.Token(c.token))
	}
	nc, e := nats.Connect(c.url, opts...)
	if e != nil {
		store.Close()
		return nil, e
	}
	closeAll := func() { nc.Close(); store.Close() }
	feed, e := exchange.OpenFeed(ctx, nc, c.project)
	if e != nil {
		closeAll()
		return nil, e
	}
	return &session{next: feed.Next, apply: store.Apply, prune: store.PruneProject, close: closeAll}, nil
}

func cli(ctx context.Context, args []string, out, diagnostics io.Writer) int {
	c, e := parse(args, out, os.Getenv)
	if errors.Is(e, flag.ErrHelp) {
		return 0
	}
	if e != nil {
		fmt.Fprintln(diagnostics, e)
		return 2
	}
	e = run(ctx, c, connect)
	if e == nil {
		if c.once {
			fmt.Fprintln(out, `{"confirmed":1}`)
		}
		return 0
	}
	if errors.Is(ctx.Err(), context.Canceled) && !c.once {
		return 0
	}
	// Only fixed messages cross the CLI boundary.
	switch {
	case errors.Is(e, errIdle):
		fmt.Fprintln(diagnostics, "no event confirmed before timeout")
	case errors.Is(e, errPending):
		fmt.Fprintln(diagnostics, "event confirmation incomplete, check archive and redelivery")
	case errors.Is(e, context.Canceled):
		fmt.Fprintln(diagnostics, "archive interrupted")
	default:
		fmt.Fprintln(diagnostics, "archive unavailable, check broker, schema and credentials")
	}
	return 1
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	code := cli(ctx, os.Args[1:], os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}
