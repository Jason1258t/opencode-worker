package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"forge.local/search"
)

func TestStdinToSearXNG(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/search" || r.URL.Query().Get("q") != "запрос &" {
			t.Error("query changed")
		}
		io.WriteString(w, `{"results":[{"title":"тест","url":"https://a.test/p#1","engine":"example"},{"url":"https://b.test/"}]}`)
	}))
	defer server.Close()
	engine, err := search.NewSearXNG(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	var out, diagnostics bytes.Buffer
	input := strings.NewReader(`{"query":"запрос &","limit":1}`)
	code := run(t.Context(), engine, nil, input, &out, &diagnostics)
	if code != 0 || diagnostics.Len() != 0 {
		t.Fatal(code, diagnostics.String())
	}
	var result struct {
		Results []search.Result `json:"results"`
		Sources []search.Source `json:"sources"`
	}
	if err := json.Unmarshal(out.Bytes(), &result); err != nil || len(result.Results) != 1 || len(result.Sources) != 1 ||
		result.Sources[0].Domain != "a.test" || len(result.Sources[0].Links) != 1 || result.Sources[0].Links[0] != "https://a.test/p#1" {
		t.Fatal(out.String(), err)
	}
}

func TestRejectOverridesBeforeCallingEngine(t *testing.T) {
	for _, input := range []string{
		`{}`, `null`, `[]`, `{"query":null}`, `{"query":1}`, `{"query":"private","limit":null}`,
		`{"query":"private","limit":0}`, `{"query":"private","limit":51}`, `{"query":"private","limit":2.5}`,
		`{"query":"private","query":"override"}`, `{"Query":"private"}`, `{"query":"private"}{}`,
		`{"query":"private","endpoint":"http://127.0.0.1"}`, `{"query":"private","url":"https://a.test"}`,
		`{"query":"private","headers":{}}`, `{"query":"private"}` + strings.Repeat(" ", maxInput),
	} {
		var out, diagnostic bytes.Buffer
		if code := run(t.Context(), nil, nil, strings.NewReader(input), &out, &diagnostic); code != 2 || out.Len() != 0 || diagnostic.String() != "{\"error\":\"invalid_request\"}\n" {
			t.Errorf("unexpected response %d %q %q", code, out.String(), diagnostic.String())
		}
	}
	if code := run(t.Context(), nil, []string{"-endpoint", "http://127.0.0.1"}, nil, io.Discard, io.Discard); code != 2 {
		t.Fatal("accepted endpoint via argv")
	}
}

type failingEngine struct{ err error }

func (e failingEngine) Search(_ context.Context, _ string, limit int) ([]search.Result, error) {
	if limit != 5 {
		panic("unexpected default limit")
	}
	return nil, e.err
}

func TestErrorBoundary(t *testing.T) {
	for err, want := range map[error]string{
		errors.New("private upstream body"): "search_failed",
		context.Canceled:                    "interrupted",
		search.ErrQuery:                     "invalid_request",
		search.ErrTooLarge:                  "invalid_response",
	} {
		var out, diagnostic bytes.Buffer
		code := run(t.Context(), failingEngine{err}, nil, strings.NewReader(`{"query":"private"}`), &out, &diagnostic)
		if code == 0 || out.Len() != 0 || diagnostic.String() != "{\"error\":\""+want+"\"}\n" {
			t.Fatal(code, diagnostic.String())
		}
	}
}
