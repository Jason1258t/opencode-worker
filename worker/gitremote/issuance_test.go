package gitremote

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestAppIssuanceBudgetBeforeMarker(t *testing.T) {
	a, _ := testApp(t, false)
	path := filepath.Join(appState(t), "issuance-17-23.pending")
	blocked := appTransport(func(*http.Request) (*http.Response, error) {
		t.Fatal("sent a request without a full budget")
		return nil, nil
	})
	short, stop := context.WithTimeout(t.Context(), 11*time.Second)
	defer stop()
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	for _, tc := range []struct {
		ctx context.Context
		err error
	}{{short, context.DeadlineExceeded}, {canceled, context.Canceled}} {
		for _, action := range []string{"read", "push", "pr-read", "pr-write"} {
			token, err := a.issue(tc.ctx, "team/demo", action, blocked)
			if token != "" || !errors.Is(err, tc.err) {
				t.Fatalf("unexpected local result for %s: %v", action, err)
			}
			if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("marker created without a dispatch budget")
			}
		}
	}
	if err := os.WriteFile(path, []byte("earlier operation"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, ctx := range []context.Context{short, canceled} {
		token, err := a.issue(ctx, "team/demo", "pr-read", blocked)
		if token != "" || !errors.Is(err, ErrAppTokenUnknown) {
			t.Fatalf("earlier operation masked by local refusal: %v", err)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != "earlier operation" {
			t.Fatal("previous marker was changed")
		}
	}
}

// Inject elapsed time or cancellation at the first budget check after the
// marker is durable, without sleeping in real time or replacing the filesystem.
type afterMarker struct {
	context.Context
	path string
	hook func()
}

func (c *afterMarker) Err() error {
	if c.hook != nil {
		if _, err := os.Lstat(c.path); err == nil {
			fn := c.hook
			c.hook = nil
			fn()
		}
	}
	return c.Context.Err()
}

func TestAppIssuanceBudgetAfterSync(t *testing.T) {
	a, _ := testApp(t, true)
	for _, scenario := range []string{"short", "canceled", "replaced"} {
		t.Run(scenario, func(t *testing.T) {
			path := filepath.Join(appState(t), "issuance-17-23.pending")
			synctest.Test(t, func(t *testing.T) {
				parent, cancel := context.WithTimeout(t.Context(), 15*time.Second)
				defer cancel()
				want := context.Canceled
				ctx := &afterMarker{Context: parent, path: path}
				ctx.hook = func() {
					if data, err := os.ReadFile(path); err != nil || !strings.HasSuffix(string(data), " pr-read\n") {
						t.Fatal("expected our recorded intent")
					}
					switch scenario {
					case "short":
						time.Sleep(4 * time.Second)
						want = context.DeadlineExceeded
					case "replaced":
						if err := os.Remove(path); err != nil {
							t.Fatal(err)
						}
						if err := os.WriteFile(path, []byte("different operation"), 0600); err != nil {
							t.Fatal(err)
						}
						want = ErrAppTokenUnknown
						cancel()
					case "canceled":
						cancel()
					}
				}
				token, err := a.issue(ctx, "team/demo", "pr-read", appTransport(func(*http.Request) (*http.Response, error) {
					t.Fatal("transport reached after budget loss")
					return nil, nil
				}))
				if ctx.hook != nil || token != "" || !errors.Is(err, want) {
					t.Fatalf("wrong result after sync: %v", err)
				}
				if scenario == "replaced" {
					if data, err := os.ReadFile(path); err != nil || string(data) != "different operation" {
						t.Fatal("cleared another operation")
					}
				} else if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("unsent request left a pending marker")
				}
			})
		})
	}
}

func TestAppIssuanceCancelDuringTransport(t *testing.T) {
	a, _ := testApp(t, true)
	path := filepath.Join(appState(t), "issuance-17-23.pending")
	ctx, cancel := context.WithTimeout(t.Context(), 22*time.Second)
	defer cancel()
	calls := 0
	transport := appTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		defer r.Body.Close()
		if _, err := os.Lstat(path); err != nil {
			t.Fatal("transport reached without intent")
		}
		cancel()
		return nil, r.Context().Err()
	})
	for _, parent := range []context.Context{ctx, ctx, t.Context()} {
		token, err := a.issue(parent, "team/demo", "pr-read", transport)
		if token != "" || !errors.Is(err, ErrAppTokenUnknown) || calls != 1 {
			t.Fatalf("canceled transport was retried or lost: %v", err)
		}
	}
	if _, err := os.Lstat(path); err != nil {
		t.Fatal("canceled transport lost its marker")
	}
}

func TestAppIssuanceWindow(t *testing.T) {
	a, _ := testApp(t, false)
	appState(t)
	synctest.Test(t, func(t *testing.T) {
		parent, cancel := context.WithTimeout(t.Context(), 22*time.Second)
		defer cancel()
		calls := 0
		transport := appTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			defer r.Body.Close()
			limit, ok := r.Context().Deadline()
			outer, _ := parent.Deadline()
			if !ok || time.Until(limit) != 12*time.Second || limit.After(outer) {
				t.Fatal("POST deadline changed or exceeded its parent")
			}
			return &http.Response{StatusCode: http.StatusForbidden, Body: http.NoBody}, nil
		})
		for _, delay := range []time.Duration{0, 10 * time.Second} {
			time.Sleep(delay)
			if _, err := a.issue(parent, "team/demo", "read", transport); !errors.Is(err, errAppDenied) {
				t.Fatalf("full window refused: %v", err)
			}
		}
		time.Sleep(time.Nanosecond)
		if _, err := a.issue(parent, "team/demo", "read", transport); !errors.Is(err, context.DeadlineExceeded) || calls != 2 || parent.Err() != nil {
			t.Fatalf("short window not refused locally: %v", err)
		}
	})
}
