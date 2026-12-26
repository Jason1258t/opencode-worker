package gitremote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestAppPreflightInstallation(t *testing.T) {
	app, _ := testApp(t, false)
	a := Access{Alias: Alias{"example", "https://github.com/team/demo.git", true}, App: &app}
	const good = `{"id":17,"repository_selection":"selected","suspended_at":null,"permissions":{"contents":"write","pull_requests":"write","metadata":"read"}}`
	for _, bad := range []string{
		strings.Replace(good, "17", "18", 1),
		strings.Replace(good, "selected", "all", 1),
		strings.Replace(good, "null", `"2026-01-01T00:00:00Z"`, 1),
		strings.Replace(good, `"suspended_at":null,`, "", 1),
		strings.Replace(good, `"id":17`, `"ID":12,"id":17`, 1),
		strings.Replace(good, "write", "read", 1),
		strings.Replace(good, `"pull_requests":"write"`, `"pull_requests":"read"`, 1),
		good + "{}",
	} {
		if !errors.Is(a.verifyInstallation(strings.NewReader(bad)), errInstallation) {
			t.Fatal("invalid installation accepted")
		}
	}
	for _, code := range []int{200, 302, 403, 404, 500} {
		calls := 0
		client := a.client()
		client.Transport = appTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			if calls != 1 || r.URL.String() != "https://api.github.com/repos/team/demo/installation" || r.Method != "GET" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				t.Fatal("unexpected installation request")
			}
			msg := "secret response"
			if code == 200 {
				msg = good
			}
			return &http.Response{StatusCode: code, Header: http.Header{"Location": {"https://example.invalid/"}}, Body: io.NopCloser(strings.NewReader(msg))}, nil
		})
		err := a.installation(t.Context(), client)
		if (err == nil) != (code == 200) || err != nil && strings.Contains(err.Error(), "secret") || calls != 1 {
			t.Fatalf("status %d", code)
		}
	}
	a.CanPublish = false
	if err := a.verifyInstallation(strings.NewReader(`{"id":17,"repository_selection":"selected","suspended_at":null,"permissions":{"contents":"read","metadata":"read"}}`)); err != nil {
		t.Fatal(err)
	}
}

func TestAppPreflightPinnedRef(t *testing.T) {
	oid := strings.Repeat("a", 40)
	target := "refs/heads/main"
	line := oid + "\t" + target
	for _, bad := range []string{"", line + "\n" + line, line + "2", oid + " refs/heads/main", "x\t" + target, strings.Repeat("b", 40) + "\t" + target} {
		if _, err := checkedRef(bad, target, oid); !errors.Is(err, ErrConflict) {
			t.Fatal("accepted ambiguous or stale Git response")
		}
	}
	for _, expected := range []string{"", oid} {
		if got, err := checkedRef(line, target, expected); err != nil || got != oid {
			t.Fatal("missing commit")
		}
	}
}

func TestPreflightTimeoutAndUnknownIssuance(t *testing.T) {
	app, _ := testApp(t, false)
	a := Access{Alias: Alias{"example", "https://github.com/team/demo.git", true}, App: &app}
	client := a.client()
	client.Transport = appTransport(func(*http.Request) (*http.Response, error) {
		return nil, fmt.Errorf("private response: %w", context.DeadlineExceeded)
	})
	err := a.installation(t.Context(), client)
	if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, unavailable) || strings.Contains(err.Error(), "private") {
		t.Fatalf("unsafe or imprecise deadline: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := refReadError(ctx, ErrAppTokenUnknown); !errors.Is(err, ErrAppTokenUnknown) || !strings.HasPrefix(err.Error(), "read token:") {
		t.Fatal("lost unknown issuance", err)
	}
	if err := refReadError(ctx, unavailable); !errors.Is(err, context.Canceled) || !strings.HasPrefix(err.Error(), "git ls-remote:") {
		t.Fatal("lost git cancellation", err)
	}
}
