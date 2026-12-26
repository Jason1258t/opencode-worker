package delivery

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

func releaseFixture(t *testing.T, server *httptest.Server) fixture {
	t.Helper()
	endpoint := server.URL + "/releases"
	f := setup(t, Step{"release", endpoint, "v1"})
	remote, err := NewHTTPRelease(endpoint, "fixture-token")
	must(t, err)
	f.Adapters["release"] = remote
	f.accept(t)
	return f
}

func sendRelease(w http.ResponseWriter, op, body string) {
	w.Header().Set("X-Forge-Project", "site")
	w.Header().Set("X-Forge-Release", "v1")
	w.Header().Set("X-Forge-SHA256", sum([]byte(payload)))
	w.Header().Set("X-Forge-Operation", op)
	io.WriteString(w, body)
}

func absent(w http.ResponseWriter) {
	w.Header().Set("X-Forge-Release", "absent")
	w.WriteHeader(404)
}

func TestHTTPReleaseLostWriteAndReadback(t *testing.T) {
	var writes atomic.Int32
	var available atomic.Bool
	type stored struct{ op, body string }
	var object atomic.Pointer[stored]
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/releases/site/v1" || r.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Error("wrong route or identity")
			w.WriteHeader(403)
			return
		}
		switch r.Method {
		case "PUT":
			data, err := io.ReadAll(r.Body)
			op := r.Header.Get("Idempotency-Key")
			if err != nil || string(data) != payload || !digest.MatchString(op) || r.Header.Get("If-None-Match") != "*" || r.Header.Get("X-Forge-SHA256") != sum(data) {
				t.Error("invalid conditional write")
				w.WriteHeader(400)
				return
			}
			writes.Add(1)
			if !object.CompareAndSwap(nil, &stored{op, string(data)}) {
				w.WriteHeader(412)
				return
			}
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			conn.Close() // committed, no HTTP reply
		case "GET":
			if r.Header.Get("Idempotency-Key") != "" {
				t.Error("unexpected operation id on GET")
			}
			current := object.Load()
			if current == nil {
				absent(w)
				return
			}
			if !available.Load() {
				w.WriteHeader(503)
				return
			}
			sendRelease(w, current.op, current.body)
		default:
			t.Error(r.Method)
		}
	}))
	defer server.Close()
	f := releaseFixture(t, server)
	r, err := f.deliver()
	want(t, err, ErrUnknown)
	if len(r.Receipts) != 1 || r.Receipts[0].Status != "unknown" {
		t.Fatal(r)
	}
	_, err = f.deliver()
	want(t, err, ErrUnknown)
	restarted := Service{StateDir: f.StateDir, Adapters: LocalAdapters()}
	restarted.Adapters["release"], err = NewHTTPRelease(server.URL+"/releases", "fixture-token")
	must(t, err)
	available.Store(true)
	must(t, os.Remove(f.path))
	r, err = restarted.Reconcile(t.Context(), f.profile, f.order, "ops")
	must(t, err)
	if writes.Load() != 1 || r.Receipts[0].Status != "confirmed" || object.Load().op != r.Receipts[0].OperationID {
		t.Fatal(r, writes.Load())
	}
	log, err := os.ReadFile(f.StateDir + "/" + sum([]byte("site")) + ".json")
	must(t, err)
	if strings.Contains(string(log), "fixture-token") || strings.Contains(fmt.Sprintf("%#v", restarted.Adapters), "fixture-token") {
		t.Fatal("release credential leaked")
	}
}

func TestHTTPReleaseReadback(t *testing.T) {
	for _, test := range []struct {
		name, status string
		want         error
		writes       int32
	}{
		{"success", "confirmed", nil, 1},
		{"foreign", "failed", ErrConflict, 0},
		{"racing-writer", "failed", ErrConflict, 1},
		{"wrong-bytes", "failed", ErrConflict, 1},
		{"missing-after-201", "unknown", ErrUnknown, 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			var writes atomic.Int32
			var key atomic.Value
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "PUT" {
					writes.Add(1)
					key.Store(r.Header.Get("Idempotency-Key"))
					if test.name == "racing-writer" {
						w.WriteHeader(412)
						return
					}
					w.WriteHeader(201)
					return
				}
				if test.name == "foreign" {
					sendRelease(w, "another", payload)
					return
				}
				op := key.Load()
				if op == nil || test.name == "missing-after-201" {
					absent(w)
					return
				}
				if test.name == "racing-writer" {
					sendRelease(w, "another", payload)
					return
				}
				if test.name == "wrong-bytes" {
					sendRelease(w, op.(string), "tampered")
					return
				}
				sendRelease(w, op.(string), payload)
			}))
			defer server.Close()
			f := releaseFixture(t, server)
			for range 2 {
				r, err := f.deliver()
				want(t, err, test.want)
				if r.Receipts[0].Status != test.status {
					t.Fatal(r)
				}
			}
			if writes.Load() != test.writes {
				t.Fatal("unexpected PUT count", writes.Load())
			}
		})
	}
}

func TestHTTPReleaseRejectsRedirectAndUntrustedTarget(t *testing.T) {
	var calls atomic.Int32
	trap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1) }))
	defer trap.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("write after ambiguous preflight")
		}
		http.Redirect(w, r, trap.URL, 307)
	}))
	defer server.Close()
	f := releaseFixture(t, server)
	r, err := f.deliver()
	if err == nil || r.Receipts[0].Status != "pending" {
		t.Fatal(r, err)
	}
	f.Adapters["release"], err = NewHTTPRelease(trap.URL, "fixture-token")
	must(t, err)
	_, err = f.deliver()
	want(t, err, ErrDenied)
	if calls.Load() != 0 {
		t.Fatal("credentials sent outside pinned service")
	}
	for _, endpoint := range []string{"http://example.invalid", "https://bad.invalid?token=x", "https://x@y.invalid", "https://a.invalid/../x", "file:///tmp/x"} {
		_, err := NewHTTPRelease(endpoint, "")
		want(t, err, ErrDenied)
	}
}
