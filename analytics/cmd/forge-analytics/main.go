package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"forge.local/analytics"
)

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, in io.Reader, out io.Writer) error {
	f := flag.NewFlagSet("forge-analytics", flag.ContinueOnError)
	db := f.String("db", "", "local SQLite path")
	output := f.String("output", "", "summary JSON destination for export")
	limit := f.Int("limit", 250, "max events per flush (1..1000)")
	maxPending := f.Int("max-pending", 0, "queue only: set persistent local capacity in events (1..1000000)")
	interval := f.Duration("interval", 30*time.Second, "sync delay between batches (1s..24h)")
	cycles := f.Int("cycles", 0, "sync cycles before stopping (0 until interrupted)")
	var search analytics.Search
	f.StringVar(&search.Project, "project", "", "recommend only: project")
	f.StringVar(&search.Origin, "origin", "", "recommend only: live, benchmark or demo")
	f.StringVar(&search.TaskID, "task", "", "recommend only: find peers by project, origin and task")
	if err := f.Parse(args); err != nil {
		return err
	}
	if f.NArg() != 1 {
		return errors.New("usage: forge-analytics -db PATH [-output FILE] [-limit N] record|replay|task-record|task-replay|recommend|summary|export|flush|pending|queue|sync, or [-output FILE] postgres-summary|postgres-export")
	}
	op := f.Arg(0)
	f.Visit(func(v *flag.Flag) {
		switch v.Name {
		case "max-pending":
			if op != "queue" || *maxPending == 0 {
				op = ""
			}
		case "task", "project", "origin":
			if op != "recommend" {
				op = ""
			}
		case "interval", "cycles":
			if op != "sync" {
				op = ""
			}
		}
	})
	if op == "" {
		return errors.New("invalid option for this command")
	}

	if (op == "export" || op == "postgres-export") && *output == "" {
		return errors.New("missing -output")
	}
	if op == "postgres-summary" || op == "postgres-export" {
		if *db != "" {
			return errors.New("omit -db when reading PostgreSQL")
		}
		sum, err := analytics.PostgresSummary(ctx, os.Getenv("FS_ANALYTICS_DSN"))
		if err != nil {
			return err
		}
		if op == "postgres-export" {
			return sum.Export(*output)
		}
		return json.NewEncoder(out).Encode(sum)
	}
	if *db == "" {
		return errors.New("missing -db")
	}
	s, err := analytics.Open(*db)
	if err != nil {
		return err
	}
	defer s.Close()
	enc := json.NewEncoder(out)
	switch op {
	case "recommend":
		reviews, err := s.Recommend(ctx, search)
		if err != nil {
			return err
		}
		return enc.Encode(reviews)
	case "record", "replay", "task-record", "task-replay":
		scan := bufio.NewScanner(in)
		line := 0
		for scan.Scan() {
			line++
			if len(bytes.TrimSpace(scan.Bytes())) == 0 {
				continue
			}
			var task analytics.TaskRecord
			var event analytics.Event
			var trace analytics.Trace
			var v any = &event
			if op == "replay" {
				v = &trace
			} else if op == "task-record" || op == "task-replay" {
				v = &task
			}
			decoder := json.NewDecoder(bytes.NewReader(scan.Bytes()))
			decoder.DisallowUnknownFields()
			if decoder.Decode(v) != nil || decoder.Decode(new(any)) != io.EOF {
				return fmt.Errorf("line %d: invalid JSON or metadata", line)
			}
			if op == "record" {
				err = s.Record(ctx, event)
			} else if op == "task-record" || op == "task-replay" {
				if op == "task-replay" && task.Origin != "benchmark" {
					return fmt.Errorf("line %d: only benchmark records allowed", line)
				}
				err = s.RecordTask(ctx, task)
			} else {
				var result analytics.Result
				result, err = s.Replay(ctx, trace)
				if err == nil {
					err = enc.Encode(result)
				}
			}
			if err != nil {
				return fmt.Errorf("line %d: %w", line, err)
			}
		}
		return scan.Err()
	case "summary":
		data, err := s.Summary(ctx)
		if err != nil {
			return err
		}
		return enc.Encode(data)
	case "export":
		return s.Export(ctx, *output)
	case "queue":
		if *maxPending != 0 {
			if err = s.SetMaxPending(ctx, *maxPending); err != nil {
				return err
			}
		}
		q, err := s.Queue(ctx)
		if err != nil {
			return err
		}
		return enc.Encode(q)
	case "sync":
		dsn := os.Getenv("FS_ANALYTICS_DSN")
		return schedule(ctx, *interval, *cycles, func(ctx context.Context) error {
			n, err := s.Flush(ctx, dsn, *limit)
			if err != nil {
				return err
			}
			q, err := s.Queue(ctx)
			if err != nil {
				return err
			}
			return enc.Encode(struct {
				Confirmed int                   `json:"confirmed"`
				Queue     analytics.QueueStatus `json:"queue"`
			}{n, q})
		})
	case "pending":
		n, err := s.Pending(ctx)
		if err != nil {
			return err
		}
		return enc.Encode(map[string]int{"pending": n})
	case "flush":
		n, err := s.Flush(ctx, os.Getenv("FS_ANALYTICS_DSN"), *limit)
		if err != nil {
			return err
		}
		return enc.Encode(map[string]int{"confirmed": n})
	default:
		return errors.New("unknown command")
	}
}

// schedule runs only one batch at a time. Flush owns the bounded retry policy.
// Failure stops this process so a broken sink cannot trigger an endless loop.
func schedule(ctx context.Context, interval time.Duration, cycles int, once func(context.Context) error) error {
	if interval < time.Second || interval > 24*time.Hour || cycles < 0 {
		return analytics.ErrInvalid
	}
	for i := 0; cycles == 0 || i < cycles; i++ {
		if i != 0 {
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(interval):
			}
		}
		if ctx.Err() != nil {
			return nil
		}
		err := once(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}
