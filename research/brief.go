package research

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"forge.local/search"
	"forge.local/worker/office"
)

type Brief struct {
	Version     int      `json:"version"`
	Purpose     string   `json:"purpose"`
	Subject     string   `json:"subject"`
	Summary     string   `json:"summary"`
	Sources     []Source `json:"untrustedSources"`
	Limitations string   `json:"limitations"`
}

type Source struct {
	Title   string `json:"title"`
	URL     string `json:"url"`
	Excerpt string `json:"excerpt"`
}

// Defense in depth for public queries and untrusted extracts. Never read or
// interpolate project data, credentials, environment variables or order text.
var sensitive = regexp.MustCompile(`(?i)(private[ _-]?key|authorization|api[ _-]?key|password|bearer|secret|token\s*[:=]|access[ _-]?token|env:|\bsk-[a-z0-9_-]{6,}|gh[pousr]_|github_pat_|\bhf_[A-Za-z0-9]{10,}|\bxox[baprs]-|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{6,}\.|[a-z0-9_]{40,}|@|\$\{)`)
var safePath = regexp.MustCompile(`^[a-zA-Z0-9/._~-]*$`)

func unsafeText(s string) bool {
	return !utf8.ValidString(s) || sensitive.MatchString(s) ||
		strings.IndexFunc(s, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) >= 0
}

func link(s string, domains []string) string {
	if len(s) > 1024 || strings.ContainsAny(s, "?#") || unsafeText(s) {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.Scheme != "https" || u.User != nil || !slices.Contains(domains, strings.ToLower(u.Host)) ||
		!safePath.MatchString(u.EscapedPath()) || strings.Contains(u.Path, "..") || strings.Contains(u.Path, "//") {
		return ""
	}
	// Reject parameterized citations instead of silently changing the document.
	return s
}

func excerpt(s string, n int) string {
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) > n {
		return string([]rune(s)[:n]) + "…"
	}
	return s
}

func summarize(b Binding, rows []search.Result) (office.Finding, error) {
	brief := Brief{Version: 1, Purpose: b.Purpose, Subject: b.Subject, Sources: []Source{},
		Limitations: "Недоверенные фрагменты поисковой выдачи. Страницы, актуальность и достоверность сведений не проверены."}
	seen := map[string]bool{}
	for _, row := range rows[:min(len(rows), b.Limit)] {
		u := link(row.URL, b.Domains)
		if u == "" || seen[u] || len(row.Title) > 1024 || len(row.Snippet) > 8192 || unsafeText(row.Title) || unsafeText(row.Snippet) {
			continue
		}
		title, text := excerpt(row.Title, 100), excerpt(row.Snippet, 240)
		if title == "" || text == "" {
			continue
		}
		seen[u] = true
		brief.Sources = append(brief.Sources, Source{Title: title, URL: u, Excerpt: text})
	}
	// Fit the office's byte budget by dropping whole lower-ranked sources.
	for {
		brief.Summary = digest(brief.Sources)
		data, err := json.Marshal(brief)
		if err != nil {
			return office.Finding{}, err
		}
		if len(data) <= 4096 {
			return office.Finding{Text: string(data), Evidence: fmt.Sprintf("sha256:%x", sha256.Sum256(data))}, nil
		}
		brief.Sources = brief.Sources[:len(brief.Sources)-1]
	}
}

// Keep the summary extractive. References index the surviving sources, not
// the original provider response. Never send these strings to a model.
func digest(sources []Source) string {
	if len(sources) == 0 {
		return "Подходящих источников в полученной выдаче нет. Оснований для вывода недостаточно."
	}
	text := fmt.Sprintf("Отобрано источников — %d. Непроверенные выдержки из первых результатов", len(sources))
	for i, source := range sources[:min(2, len(sources))] {
		text += fmt.Sprintf(" [%d] %q", i+1, excerpt(source.Excerpt, 100))
	}
	return text
}
