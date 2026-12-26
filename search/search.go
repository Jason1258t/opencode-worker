// Package search collects ranked search results without visiting result URLs.
// Returned text and links are untrusted data, even after normalization.
package search

import (
	"context"
	"errors"
	"html"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxResults    = 50
	MaxQueryRunes = 512
	MaxURLBytes   = 2048
)

var (
	ErrQuery = errors.New("search: invalid query")
	ErrLimit = errors.New("search: invalid result limit")
)

// Result contains only the fields needed for attribution and selection.
type Result struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Snippet string `json:"snippet"`
	Engine  string `json:"engine"`
}

// Engine returns results in provider order, or an empty slice on a valid miss.
type Engine interface {
	Search(context.Context, string, int) ([]Result, error)
}

// Source preserves the first spelling of each link, including its fragment.
type Source struct {
	Domain string   `json:"domain"`
	Links  []string `json:"links"`
}

func queryText(q string) (string, error) {
	if len(q) > MaxQueryRunes*utf8.UTFMax || !utf8.ValidString(q) {
		return "", ErrQuery
	}
	q = strings.Join(strings.Fields(q), " ")
	if q == "" || utf8.RuneCountInString(q) > MaxQueryRunes || strings.IndexFunc(q, unsafeRune) >= 0 {
		return "", ErrQuery
	}
	return q, nil
}

func unsafeRune(r rune) bool {
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
}

var markup = regexp.MustCompile(`</?[a-zA-Z!][^<>]*>`)

// SearXNG snippets may contain highlighting. Produce single-line display text.
// This is not an HTML sanitizer. Render these strings as text.
func display(s string, maxRunes int) string {
	s = markup.ReplaceAllString(html.UnescapeString(s), " ")
	var b strings.Builder
	space, n := false, 0
	for _, r := range s {
		if unicode.IsSpace(r) || unsafeRune(r) {
			space = n > 0
			continue
		}
		if space {
			if n+1 >= maxRunes {
				break
			}
			b.WriteByte(' ')
			n++
			space = false
		}
		b.WriteRune(r)
		n++
		if n == maxRunes {
			break
		}
	}
	return b.String()
}

func validPort(u *url.URL) bool {
	if u.Port() == "" {
		return !strings.HasSuffix(u.Host, ":")
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && port > 0
}

var sharedNetwork = netip.MustParsePrefix("100.64.0.0/10")

// This filter is entirely syntactic. In particular it never resolves a host.
func publicHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		return ip.Zone() == "" && ip.IsGlobalUnicast() && !ip.IsPrivate() && !sharedNetwork.Contains(ip)
	}
	if len(host) > 253 || !strings.Contains(host, ".") || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return false
	}
	for part := range strings.SplitSeq(host, ".") {
		if len(part) == 0 || len(part) > 63 || part[0] == '-' || part[len(part)-1] == '-' {
			return false
		}
		for _, r := range part {
			if r != '-' && !unicode.IsLetter(r) && !unicode.IsDigit(r) {
				return false
			}
		}
	}
	// Reject ambiguous abbreviated numeric addresses such as 127.1.
	tld := host[strings.LastIndexByte(host, '.')+1:]
	return strings.IndexFunc(tld, unicode.IsLetter) >= 0
}

// Do not return known credential-bearing links, even as citations. Dropping
// individual parameters could change the destination, so skip the whole URL.
func sensitiveParams(raw string) bool {
	if !strings.Contains(raw, "=") {
		return false
	}
	params, err := url.ParseQuery(raw)
	if err != nil {
		return true
	}
	for name := range params {
		switch strings.ToLower(name) {
		case "access_token", "id_token", "token", "api_key", "apikey", "password", "x-amz-signature", "x-goog-signature":
			return true
		}
	}
	return false
}

type link struct {
	raw, key, domain string
}

func parseLink(raw string) (link, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > MaxURLBytes || !utf8.ValidString(raw) || strings.ContainsAny(raw, "\\<>\"") ||
		strings.IndexFunc(raw, unicode.IsSpace) >= 0 || strings.IndexFunc(raw, unsafeRune) >= 0 {
		return link{}, false
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") || !validPort(u) {
		return link{}, false
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if !publicHost(host) || sensitiveParams(u.RawQuery) || sensitiveParams(u.EscapedFragment()) {
		return link{}, false
	}
	// Canonicalize only the deduplication key. Never rewrite a citation or
	// discard query parameters that can select a different document.
	port := u.Port()
	if port == "" || (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		u.Host = host
		if strings.Contains(host, ":") {
			u.Host = "[" + host + "]"
		}
	} else {
		u.Host = net.JoinHostPort(host, port)
	}
	if u.Path == "" {
		u.Path = "/"
	}
	u.Fragment, u.RawFragment = "", ""
	return link{raw, u.String(), strings.TrimPrefix(host, "www.")}, true
}

// Normalize merges ranked batches, drops invalid and duplicate links, and
// applies limits after filtering. Set perDomain to zero for no domain quota.
func Normalize(in []Result, limit, perDomain int) ([]Result, error) {
	if limit < 1 || limit > MaxResults || perDomain < 0 || perDomain > MaxResults {
		return nil, ErrLimit
	}
	out := make([]Result, 0, min(len(in), limit))
	seen := make(map[string]bool)
	count := make(map[string]int)
	for _, item := range in {
		l, ok := parseLink(item.URL)
		if !ok || seen[l.key] || (perDomain != 0 && count[l.domain] >= perDomain) {
			continue
		}
		seen[l.key] = true
		count[l.domain]++
		out = append(out, Result{
			Title: display(item.Title, 240), URL: l.raw,
			Snippet: display(item.Snippet, 1024), Engine: display(item.Engine, 64),
		})
		if len(out) == limit {
			break
		}
	}
	return out, nil
}

// GroupSources groups up to MaxResults unique links by hostname, ignoring a
// leading www. Both groups and their links follow first occurrence order.
func GroupSources(results []Result) []Source {
	out := make([]Source, 0)
	index := make(map[string]int)
	seen := make(map[string]bool)
	for _, item := range results {
		l, ok := parseLink(item.URL)
		if !ok || seen[l.key] {
			continue
		}
		seen[l.key] = true
		i, exists := index[l.domain]
		if !exists {
			i = len(out)
			index[l.domain] = i
			out = append(out, Source{Domain: l.domain})
		}
		out[i].Links = append(out[i].Links, l.raw)
		if len(seen) == MaxResults {
			break
		}
	}
	return out
}
