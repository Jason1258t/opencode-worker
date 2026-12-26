package gateway

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestProbeReservation(t *testing.T) {
	ctx := t.Context()
	t.Setenv("FS_EGRESS_FILE", "")
	waiting, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/v1/models" {
			t.Error("unexpected provider request")
		}
		if calls.Add(1) == 1 {
			close(waiting)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			io.WriteString(w, `{"data":[{"id":"tiny"}]}`)
			return
		}
		w.WriteHeader(403)
	}))
	defer catalog.Close()
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	t.Setenv("FS_RESERVE_FIXTURE", "fixture-only")
	t.Setenv("FS_RESERVE_FIXTURE_BASE_URL", catalog.URL+"/v1")
	path := filepath.Join(t.TempDir(), "library.db")
	open := func() *Library {
		l, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		return l
	}
	l, other := open(), open()
	c, err := l.Change(ctx, "owner", "create", "local", Fields{Name: "Profile", Format: Chat, BaseURL: catalog.URL + "/v1", Model: "tiny", Enabled: true, KeyRef: "env:FS_RESERVE_FIXTURE"}, false)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		p, err := l.TestOnce(ctx, "owner", "probe", "local", 1)
		if err == nil && !p.OK {
			err = errors.New("missing successful probe")
		}
		done <- err
	}()
	select {
	case <-waiting:
	case <-time.After(5 * time.Second):
		t.Fatal("probe did not start")
	}
	if _, err = other.TestOnce(ctx, "owner", "probe", "local", 1); !errors.Is(err, ErrProbeUnknown) {
		t.Fatal("in-flight duplicate", err)
	}
	c.Model = "changed"
	if _, err = other.Change(ctx, "owner", "probe", c.ID, c.Fields, false); !errors.Is(err, ErrReuse) {
		t.Fatal("missing operation conflict", err)
	}
	if _, err = other.Change(ctx, "owner", "edit", c.ID, c.Fields, false); err != nil {
		t.Fatal(err)
	}
	if p, err := other.Test(ctx, "local", 2); err != nil || p.Detail != "denied" {
		t.Fatal(p, err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if p, err := other.TestOnce(ctx, "owner", "probe", "local", 1); err != nil || !p.OK {
		t.Fatal(p, err)
	}
	rows, err := other.ModelMatrix(ctx)
	if err != nil || len(rows) != 1 || rows[0].Detail != "denied" || calls.Load() != 2 {
		t.Fatal("stale revision replaced health", err, rows, calls.Load())
	}

	// Interrupt the second transaction between receipt and health. A new
	// process must see the pending reservation, never a partial success.
	if _, err = l.db.Exec("CREATE TRIGGER stop_health BEFORE INSERT ON fs_health BEGIN SELECT RAISE(ABORT,'storage fault'); END;"); err != nil {
		t.Fatal(err)
	}
	if _, err = l.TestOnce(ctx, "owner", "failure", "local", 2); !errors.Is(err, ErrProbeUnknown) {
		t.Fatal(err)
	}
	if _, err = l.db.Exec("DROP TRIGGER stop_health"); err != nil {
		t.Fatal(err)
	}
	if err = l.Close(); err != nil {
		t.Fatal(err)
	}
	if err = other.Close(); err != nil {
		t.Fatal(err)
	}
	reopened := open()
	if _, err = reopened.TestOnce(ctx, "owner", "failure", "local", 2); !errors.Is(err, ErrProbeUnknown) || calls.Load() != 3 {
		t.Fatal("torn receipt or duplicate", err, calls.Load())
	}
}
