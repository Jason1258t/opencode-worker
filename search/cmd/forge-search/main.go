// Command forge-search accepts one query from a tool caller on stdin.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/signal"
	"syscall"
	"unicode/utf8"

	"forge.local/search"
)

// The model controls neither the destination nor the network policy.
const endpoint = "http://127.0.0.1:19088"
const maxInput = 4096

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	engine, err := search.NewSearXNG(endpoint)
	if err != nil {
		stop()
		os.Exit(fail(os.Stderr, "configuration_error", 1))
	}
	code := run(ctx, engine, os.Args[1:], os.Stdin, os.Stdout, os.Stderr)
	stop()
	os.Exit(code)
}

func fail(dst io.Writer, code string, status int) int {
	_ = json.NewEncoder(dst).Encode(map[string]string{"error": code})
	return status
}

// Accept exactly one object with distinct, case-sensitive keys. No generic
// configuration, extra JSON documents, arbitrary headers or destination fields.
func request(in io.Reader) (string, int, bool) {
	data, err := io.ReadAll(io.LimitReader(in, maxInput+1))
	if err != nil || len(data) > maxInput || !utf8.Valid(data) {
		return "", 0, false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return "", 0, false
	}
	var query string
	limit := 5
	seen := map[string]bool{}
	for d.More() {
		tok, err := d.Token()
		key, ok := tok.(string)
		if err != nil || !ok || seen[key] {
			return "", 0, false
		}
		seen[key] = true
		switch key {
		case "query":
			if d.Decode(&query) != nil || query == "" {
				return "", 0, false
			}
		case "limit":
			limit = 0
			if d.Decode(&limit) != nil || limit < 1 || limit > search.MaxResults {
				return "", 0, false
			}
		default:
			return "", 0, false
		}
	}
	if tok, err := d.Token(); err != nil || tok != json.Delim('}') || !seen["query"] || d.Decode(new(any)) != io.EOF {
		return "", 0, false
	}
	return query, limit, true
}

func run(ctx context.Context, engine search.Engine, args []string, in io.Reader, out, diagnostic io.Writer) int {
	if len(args) != 0 {
		return fail(diagnostic, "invalid_request", 2)
	}
	query, limit, ok := request(in)
	if !ok {
		return fail(diagnostic, "invalid_request", 2)
	}
	results, err := engine.Search(ctx, query, limit)
	switch {
	case errors.Is(err, search.ErrQuery), errors.Is(err, search.ErrLimit):
		return fail(diagnostic, "invalid_request", 2)
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return fail(diagnostic, "interrupted", 1)
	case errors.Is(err, search.ErrResponse), errors.Is(err, search.ErrTooLarge):
		return fail(diagnostic, "invalid_response", 1)
	case err != nil:
		return fail(diagnostic, "search_failed", 1)
	}
	response := struct {
		Results []search.Result `json:"results"`
		Sources []search.Source `json:"sources"`
	}{results, search.GroupSources(results)}
	if json.NewEncoder(out).Encode(response) != nil {
		return fail(diagnostic, "output_failed", 1)
	}
	return 0
}
