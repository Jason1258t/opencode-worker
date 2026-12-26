package search

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func engineFor(t *testing.T, handler http.HandlerFunc) Engine {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	engine, err := NewSearXNG(server.URL + "/meta/")
	if err != nil {
		t.Fatal(err)
	}
	return engine
}

func TestSearXNGRealHTTP(t *testing.T) {
	var calls atomic.Int32
	trap := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("followed a result URL")
	}))
	defer trap.Close()
	const query = "Поиск C++ &format=html #tag"
	engine := engineFor(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		q := r.URL.Query()
		if r.Method != "GET" || r.URL.Path != "/meta/search" || len(q) != 2 || q.Get("q") != query || q.Get("format") != "json" ||
			r.Header.Get("Accept") != "application/json" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("unexpected request")
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"query":"ignored","results":[
			{"url":%q},null,{"title":42,"url":"https://malformed.test/"},
			{"url":"https://a.test/p#one","title":"A","content":"<b>First</b> hit","engine":"example","raw":"PRIVATE","image_src":"PRIVATE"},
			{"url":"https://A.test:443/p#two","title":"duplicate"},
			{"url":"https://b.test/p","title":"B"},
			{"url":"https://c.test/p","title":"C"}]}`, trap.URL)
	})
	results, err := engine.Search(t.Context(), "  Поиск\t C++ &format=html #tag\n", 2)
	if err != nil || len(results) != 2 || results[0] != (Result{"A", "https://a.test/p#one", "First hit", "example"}) || results[1].Title != "B" {
		t.Fatal(results, err)
	}
	data, err := json.Marshal(results)
	if err != nil || strings.Contains(string(data), "PRIVATE") || calls.Load() != 1 {
		t.Fatal(string(data), err, calls.Load())
	}
}

func TestEmptyIsNotRetried(t *testing.T) {
	var calls atomic.Int32
	engine := engineFor(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		io.WriteString(w, `{"results":[]}`)
	})
	results, err := engine.Search(t.Context(), "a", 5)
	if err != nil || results == nil || len(results) != 0 || calls.Load() != 1 {
		t.Fatal(results, err, calls.Load())
	}
}

func TestResponseErrors(t *testing.T) {
	for _, raw := range []string{"", "<html>private</html>", "null", "{}", `{"results":null}`, `{"results":{}}`, `{"results":[`, `{"results":[]}{}`, "{\"results\":[\"\xff\"]}"} {
		if _, err := decode([]byte(raw), 3); !errors.Is(err, ErrResponse) {
			t.Errorf("accepted malformed response %q: %v", raw, err)
		}
	}
	body := `{"results":[` + strings.Repeat("null,", maxRows) + `{"url":"https://b.test"}]}`
	if got, err := decode([]byte(body), 3); err != nil || len(got) > 0 {
		t.Fatal(got, err)
	}
	for _, gzipBody := range []bool{false, true} {
		engine := engineFor(t, func(w http.ResponseWriter, r *http.Request) {
			if gzipBody {
				w.Header().Set("Content-Encoding", "gzip")
				z := gzip.NewWriter(w)
				defer z.Close()
				io.WriteString(z, strings.Repeat(" ", maxResponseBytes+1))
				return
			}
			w.Header().Set("Content-Length", fmt.Sprint(maxResponseBytes+1))
			w.WriteHeader(200)
		})
		if _, err := engine.Search(t.Context(), "a", 1); !errors.Is(err, ErrTooLarge) {
			t.Fatalf("gzip=%t: %v", gzipBody, err)
		}
	}
}

func TestNoRedirectRetryOrDisclosure(t *testing.T) {
	for _, status := range []int{302, 403, 429, 503} {
		var calls atomic.Int32
		engine := engineFor(t, func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			w.Header().Set("Location", "/do-not-follow")
			http.Error(w, "private error body", status)
		})
		_, err := engine.Search(t.Context(), "private query", 1)
		var statusErr *HTTPError
		if !errors.As(err, &statusErr) || statusErr.StatusCode != status || strings.Contains(err.Error(), "private") || calls.Load() != 1 {
			t.Fatal(err, calls.Load())
		}
	}
	engine := engineFor(t, func(w http.ResponseWriter, r *http.Request) {
		conn, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		conn.Close()
	})
	if _, err := engine.Search(t.Context(), "private query", 1); err != ErrUnavailable {
		t.Fatal(err)
	}
}

func TestRejectInvalidInputBeforeNetwork(t *testing.T) {
	for _, endpoint := range []string{"", "/search", "file:///tmp/x", "http://example.org", "https://user:secret@example.org", "http://127.0.0.1:0", "https://example.org/?q=a", "https://example.org/#anchor", "http://127.0.0.1/../foo", "https://example.org/%2f"} {
		if _, err := NewSearXNG(endpoint); !errors.Is(err, ErrEndpoint) {
			t.Errorf("accepted %q", endpoint)
		}
	}
	for _, endpoint := range []string{"http://127.0.0.1:19088", "http://[::1]:8080/", "https://searx.example.org/search"} {
		if _, err := NewSearXNG(endpoint); err != nil {
			t.Error(err)
		}
	}
	engine := engineFor(t, func(http.ResponseWriter, *http.Request) { t.Error("unexpected query") })
	for _, query := range []string{"", " \t\n", "a\x00b", "abc\u202e", strings.Repeat("я", MaxQueryRunes+1), "\xff"} {
		if _, err := engine.Search(t.Context(), query, 1); !errors.Is(err, ErrQuery) {
			t.Error(err)
		}
	}
	for _, limit := range []int{-1, 0, MaxResults + 1} {
		if _, err := engine.Search(t.Context(), "a", limit); !errors.Is(err, ErrLimit) {
			t.Error(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := engine.Search(ctx, "query", 2); !errors.Is(err, context.Canceled) {
		t.Error(err)
	}
}

func TestDeadlineDuringRead(t *testing.T) {
	engine := engineFor(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"results":[`)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, err := engine.Search(ctx, "query", 1); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestThrottledEnginesAreNotEmptyResearch(t *testing.T) {
	if _, err := decode([]byte(`{"results":[],"unresponsive_engines":[["a","CAPTCHA"],["b","too many requests"]]}`), 1); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
	if rows, err := decode([]byte(`{"results":[{"title":"Public","url":"https://example.org/ref","content":"Excerpt"}],"unresponsive_engines":[["b","too many requests"]]}`), 1); err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	if rows, err := decode([]byte(`{"results":[],"unresponsive_engines":[]}`), 1); err != nil || len(rows) != 0 {
		t.Fatal(rows, err)
	}
}
