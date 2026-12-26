package gateway

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestModelMatrixSelection(t *testing.T) {
	t.Setenv("FS_EGRESS_FILE", "")
	ctx := t.Context()
	var requests atomic.Int32
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != "GET" || r.URL.Path != "/v1/models" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(400)
			return
		}
		if requests.Load() == 3 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		io.WriteString(w, `{"data":[{"id":"second"}]}`)
	}))
	defer catalog.Close()
	t.Setenv("FS_MATRIX_TEST", "fixture-only")
	t.Setenv("FS_MATRIX_TEST_BASE_URL", catalog.URL+"/v1")
	path := filepath.Join(t.TempDir(), "library.db")
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { l.Close() }()
	ids := []string{"a", "b"}
	for i, model := range []string{"first", "second"} {
		f := Fields{Name: "Profile", BaseURL: catalog.URL + "/v1", Format: Chat, KeyRef: "env:FS_MATRIX_TEST", Model: model, Enabled: true}
		if _, err := l.Change(ctx, "editor", ids[i], ids[i], f, false); err != nil {
			t.Fatal(err)
		}
	}
	route := Route{ID: "writer", Harness: "opencode", Connections: ids, FallbackOnLimit: true, MaxCalls: 3, TimeoutSeconds: 30}
	if _, err := l.ChangeRoute(ctx, "operator", "approve", route, false); err != nil {
		t.Fatal(err)
	}
	check := func(statusA, statusB string, want ...string) {
		t.Helper()
		rows, err := l.ModelMatrix(ctx)
		if err != nil || len(rows) != 2 || rows[0].ConnectionID != "a" || rows[1].ConnectionID != "b" ||
			rows[0].Status != statusA || rows[1].Status != statusB || !slices.Equal(rows[0].Harnesses, Supported(Chat)) {
			t.Fatalf("matrix %+v, %v", rows, err)
		}
		c, err := l.Select(ctx, "opencode", ids)
		if err != nil || c.ID != want[0] {
			t.Fatalf("selected %q, want %q: %v", c.ID, want[0], err)
		}
		r, plan, err := l.ResolveRoute(ctx, route.ID)
		if err != nil || len(plan) != len(want) || r.Revision != 1 || r.MaxCalls != route.MaxCalls || !r.FallbackOnLimit {
			t.Fatalf("plan length %d, route %+v: %v", len(plan), r, err)
		}
		for i, id := range want {
			if plan[i].ID != id {
				t.Fatalf("plan[%d] = %q, want %q", i, plan[i].ID, id)
			}
		}
	}
	check("unknown", "unknown", "a", "b")
	for i, id := range ids {
		p, err := l.Test(ctx, id, 1)
		if err != nil || p.OK != (i == 1) {
			t.Fatal(p, err)
		}
	}
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	l = reopened
	check("unavailable", "listed", "b")
	if _, err := l.db.Exec("UPDATE fs_health SET observed=? WHERE id='a'", time.Now().Add(-2*time.Minute).Unix()); err != nil {
		t.Fatal(err)
	}
	check("stale", "listed", "a", "b")
	// A gateway without a catalog may still serve this model.
	if p, err := l.Test(ctx, "a", 1); err != nil || p.Detail != "catalog_unsupported" {
		t.Fatal(p, err)
	}
	check("unknown", "listed", "a", "b")
	if _, err := l.db.Exec("UPDATE fs_health SET observed=?, result=? WHERE id='a'", time.Now().Unix(), []byte(`{"ok":false,"detail":"fixture-only"}`)); err != nil {
		t.Fatal(err)
	}
	check("unknown", "listed", "a", "b")
	rows, err := l.ModelMatrix(ctx)
	b, _ := json.Marshal(rows)
	if err != nil || strings.Contains(string(b), "fixture-only") || rows[0].Detail != "invalid_observation" {
		t.Fatal("untrusted probe detail exposed", err)
	}
	c, err := l.Get(ctx, "b")
	if err != nil {
		t.Fatal(err)
	}
	c.Model = "replacement"
	if _, err = l.Change(ctx, "editor", "replace", "b", c.Fields, false); err != nil {
		t.Fatal(err)
	}
	rows, err = l.ModelMatrix(ctx)
	if err != nil || rows[1].Status != "unknown" || rows[1].ObservedAt != nil {
		t.Fatal("obsolete revision reused", rows, err)
	}
	if _, _, err = l.ResolveRoute(ctx, route.ID); !errors.Is(err, ErrChanged) {
		t.Fatal("route pin bypassed", err)
	}
	if requests.Load() != 3 {
		t.Fatal("implicit network call", requests.Load())
	}
}

func TestModelMatrixFreshness(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	for detail, want := range map[string]string{
		"model_listed": "listed", "model_not_listed": "unavailable", "denied": "unavailable", "egress_denied": "unavailable",
		"rate_limited": "unavailable", "unreachable": "unavailable", "catalog_unsupported": "unknown",
		"catalog_error": "unknown", "invalid_catalog": "unknown", "missing_key_or_binding": "unknown",
	} {
		data, _ := json.Marshal(Probe{OK: detail == "model_listed", Detail: detail})
		for age, expected := range map[int64]string{59: want, 60: "stale"} {
			status, reason, at := catalogStatus(now, now.Unix()-age, data)
			if status != expected || reason != detail || at == nil || at.Unix() != now.Unix()-age {
				t.Fatalf("%s age %ds: %s %s %v", detail, age, status, reason, at)
			}
		}
	}
}
