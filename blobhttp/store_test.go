package blobhttp

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	storage "forge.local/contracts/storage/v1"
)

const secret = "sb_secret_fake-credential"

func fixture(t *testing.T, h http.HandlerFunc) *Store {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	s, e := New(srv.URL+"/storage/v1/", "private", secret)
	if e != nil {
		t.Fatal(e)
	}
	return s
}
func obj(b string) storage.Object {
	return storage.Object{ProjectID: "project", ArtifactID: "artifact-1", SizeBytes: int64(len(b)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(b)))}
}
func TestImmutable(t *testing.T) {
	for _, data := range []string{"", "fixture"} {
		t.Run(fmt.Sprintf("%d", len(data)), func(t *testing.T) {
			var stored atomic.Pointer[string]
			var posts atomic.Int32
			s := fixture(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("apikey") != secret || r.Header.Get("Authorization") != "" {
					t.Error("wrong credentials")
				}
				if r.Method == "POST" {
					posts.Add(1)
					if r.URL.Path != "/storage/v1/object/private/project/artifact-1" || r.Header.Get("x-upsert") != "false" || r.Header.Get("Content-Type") != "application/octet-stream" {
						t.Error("invalid upload")
					}
					b, e := io.ReadAll(r.Body)
					if e != nil || int64(len(b)) != r.ContentLength {
						t.Error("invalid length")
					}
					text := string(b)
					if !stored.CompareAndSwap(nil, &text) {
						w.WriteHeader(409)
						return
					}
					// An upstream commit followed by a transport loss must not trigger a replay.
					c, _, e := w.(http.Hijacker).Hijack()
					if e != nil {
						t.Error(e)
						return
					}
					c.Close()
					return
				}
				if r.Method != "GET" || r.URL.Path != "/storage/v1/object/authenticated/private/project/artifact-1" {
					t.Error("invalid read")
				}
				if body := stored.Load(); body != nil {
					io.WriteString(w, *body)
					return
				}
				w.WriteHeader(400)
				io.WriteString(w, `{"statusCode":"404","error":"not_found","message":"Object not found"}`)
			})
			o := obj(data)
			ctx := t.Context()
			if _, e := s.Stat(ctx, o.ProjectID, o.ArtifactID); !errors.Is(e, os.ErrNotExist) {
				t.Fatal(e)
			}
			if e := s.PutIfAbsent(ctx, o, strings.NewReader(data)); e != nil || posts.Load() != 1 {
				t.Fatalf("lost response %v", e)
			}
			if e := s.PutIfAbsent(ctx, o, strings.NewReader(data)); e != nil {
				t.Fatal(e)
			}
			if e := s.PutIfAbsent(ctx, obj("changed"), strings.NewReader("changed")); !errors.Is(e, ErrMismatch) {
				t.Fatal(e)
			}
			if e := s.PutIfAbsent(ctx, o, strings.NewReader(data+"extra")); !errors.Is(e, ErrMismatch) || posts.Load() != 3 {
				t.Fatal("corrupt upload reached network")
			}
			f, e := s.Open(ctx, o)
			if e != nil {
				t.Fatal(e)
			}
			defer f.Close()
			got, e := io.ReadAll(f)
			if e != nil || string(got) != data {
				t.Fatal("incorrect download")
			}
			o.SHA256 = obj("different").SHA256
			if _, e = s.Open(ctx, o); !errors.Is(e, ErrMismatch) {
				t.Fatal("corrupt data exposed")
			}
		})
	}
}

func TestValidation(t *testing.T) {
	for _, url := range []string{"", "http://example.org", "https://user@example.org", "https://example.org/storage/v1/../private", "https://example.org?token=leak", "https://example.org#fragment", "https://example.org:65536"} {
		if _, e := New(url, "files", secret); !errors.Is(e, ErrInvalid) {
			t.Error("invalid URL accepted")
		}
	}
	s, e := New("https://project.supabase.co", "files", secret)
	if e != nil {
		t.Fatal(e)
	}
	for _, id := range []string{"", "..", "a/../b", "./foo", "file?token", "bad%2fpath", "other#data", "x\\y"} {
		if _, e := New("https://project.supabase.co", id, secret); !errors.Is(e, ErrInvalid) {
			t.Error("invalid bucket accepted")
		}
		if _, e := s.Stat(t.Context(), "p", id); !errors.Is(e, ErrInvalid) {
			t.Error("invalid id")
		}
	}
	o := obj("x")
	o.SizeBytes = MaxBytes + 1
	if _, e := s.Open(t.Context(), o); !errors.Is(e, ErrInvalid) {
		t.Fatal(e)
	}
	if strings.Contains(fmt.Sprintf("%v %+v %#v", s, s, s), secret) {
		t.Fatal("credential logged")
	}
}
func TestRedirectAndErrors(t *testing.T) {
	sink := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("redirect followed") }))
	defer sink.Close()
	s := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/absent"):
			w.WriteHeader(404)
			io.WriteString(w, `{"code":"NoSuchKey"}`)
		case strings.HasSuffix(r.URL.Path, "/bucket"):
			w.WriteHeader(404)
			io.WriteString(w, `{"code":"NoSuchBucket"}`)
		case strings.HasSuffix(r.URL.Path, "/denied"):
			http.Error(w, secret, 403)
		case strings.HasSuffix(r.URL.Path, "/huge"):
			w.Header().Set("Content-Length", "8388609")
			w.WriteHeader(200)
		default:
			http.Redirect(w, r, sink.URL, 307)
		}
	})
	ctx := t.Context()
	for id, expected := range map[string]error{"absent": os.ErrNotExist, "bucket": ErrUnavailable, "denied": ErrUnavailable, "huge": ErrMismatch, "redirect": ErrUnavailable} {
		if _, e := s.Stat(ctx, "p", id); !errors.Is(e, expected) || strings.Contains(e.Error(), secret) {
			t.Errorf("failed %s", id)
		}
	}
	if e := s.PutIfAbsent(ctx, obj("x"), strings.NewReader("x")); !errors.Is(e, ErrUnavailable) {
		t.Fatal(e)
	}
}
func TestRetryAndTimeout(t *testing.T) {
	var calls atomic.Int32
	s := fixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1:
			w.WriteHeader(503)
		case 2:
			io.WriteString(w, "x")
		default:
			<-r.Context().Done()
		}
	})
	o := obj("x")
	if got, e := s.Stat(t.Context(), o.ProjectID, o.ArtifactID); e != nil || got != o {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, e := s.Stat(ctx, "p", "id"); !errors.Is(e, context.DeadlineExceeded) {
		t.Fatal(e)
	}
}
func TestLegacyAndUnconfirmed(t *testing.T) {
	const jwt = "eyJdemo.fake.jwt"
	var posts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+jwt || r.Header.Get("apikey") != jwt {
			t.Error("missing legacy headers")
		}
		if r.Method == "POST" {
			posts.Add(1)
			w.WriteHeader(201)
			return
		}
		w.WriteHeader(404)
	}))
	defer srv.Close()
	s, e := New(srv.URL, "bucket", jwt)
	if e != nil {
		t.Fatal(e)
	}
	if e = s.PutIfAbsent(t.Context(), obj("a"), strings.NewReader("a")); !errors.Is(e, ErrUnknown) || posts.Load() != 1 {
		t.Fatal(e)
	}
}
