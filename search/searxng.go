package search

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxResponseBytes = 2 << 20
	maxRows          = 256
)

var (
	ErrEndpoint    = errors.New("search: invalid SearXNG endpoint")
	ErrUnavailable = errors.New("search: SearXNG unavailable")
	ErrResponse    = errors.New("search: invalid SearXNG response")
	ErrTooLarge    = errors.New("search: SearXNG response too large")
)

// HTTPError exposes only the status, never the request URL, query or body.
type HTTPError struct{ StatusCode int }

func (e *HTTPError) Error() string {
	return fmt.Sprintf("search: SearXNG returned HTTP %d", e.StatusCode)
}

type searxng struct {
	endpoint url.URL
	client   *http.Client
}

// NewSearXNG binds a trusted service base URL. Plain HTTP is restricted to a
// loopback IP. No redirects, ambient proxy configuration or retries are used.
func NewSearXNG(baseURL string) (Engine, error) {
	u, err := url.Parse(baseURL)
	if err != nil || u.Hostname() == "" || u.User != nil || !validPort(u) ||
		len(baseURL) > MaxURLBytes || strings.IndexFunc(baseURL, unicode.IsSpace) >= 0 ||
		strings.IndexFunc(baseURL, unsafeRune) >= 0 || strings.Contains(u.Path, "//") ||
		strings.ContainsAny(baseURL, "?#%\\") || !utf8.ValidString(baseURL) {
		return nil, ErrEndpoint
	}
	if u.Scheme != "https" {
		ip, err := netip.ParseAddr(u.Hostname())
		if u.Scheme != "http" || err != nil || !ip.IsLoopback() {
			return nil, ErrEndpoint
		}
	}
	u.Path = strings.TrimSuffix(u.Path, "/")
	if u.Path != "" && path.Clean(u.Path) != u.Path {
		return nil, ErrEndpoint
	}
	if !strings.HasSuffix(u.Path, "/search") {
		u.Path += "/search"
	}
	client := &http.Client{
		Transport: &http.Transport{
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: 64 << 10,
			TLSHandshakeTimeout:    5 * time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return &searxng{*u, client}, nil
}

func (s *searxng) Search(ctx context.Context, query string, limit int) ([]Result, error) {
	if limit < 1 || limit > MaxResults {
		return nil, ErrLimit
	}
	query, err := queryText(query)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	target := s.endpoint
	target.RawQuery = url.Values{"q": {query}, "format": {"json"}}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, ErrEndpoint
	}
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &HTTPError{StatusCode: resp.StatusCode}
	}
	if resp.ContentLength > maxResponseBytes {
		return nil, ErrTooLarge
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, ErrUnavailable
	}
	if len(body) > maxResponseBytes {
		return nil, ErrTooLarge
	}
	results, err := decode(body, limit)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return results, err
}

func decode(body []byte, limit int) ([]Result, error) {
	var envelope struct {
		Results     json.RawMessage   `json:"results"`
		Unavailable []json.RawMessage `json:"unresponsive_engines"`
	}
	if !utf8.Valid(body) || json.Unmarshal(body, &envelope) != nil {
		return nil, ErrResponse
	}
	rows := json.NewDecoder(bytes.NewReader(envelope.Results))
	if tok, err := rows.Token(); err != nil || tok != json.Delim('[') {
		return nil, ErrResponse
	}
	// The outer decoder has already validated the full JSON document. Limit
	// even very small rows and isolate a malformed field to its own result.
	items := make([]Result, 0, limit)
	for n := 0; n < maxRows && rows.More(); n++ {
		var raw json.RawMessage
		if rows.Decode(&raw) != nil {
			return nil, ErrResponse
		}
		var row struct{ Title, URL, Content, Engine string }
		if json.Unmarshal(raw, &row) != nil || row.URL == "" {
			continue
		}
		items = append(items, Result{Title: row.Title, URL: row.URL, Snippet: row.Content, Engine: row.Engine})
	}
	// SearXNG also returns HTTP 200 when every engine was throttled.
	if len(items) == 0 && len(envelope.Unavailable) > 0 {
		return nil, ErrUnavailable
	}
	return Normalize(items, limit, 0)
}
