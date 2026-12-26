// Package blobhttp implements immutable private objects over Supabase Storage.
package blobhttp

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	storage "forge.local/contracts/storage/v1"
)

const MaxBytes int64 = 8 << 20

var (
	ErrInvalid     = errors.New("invalid storage configuration or object")
	ErrMismatch    = errors.New("object integrity mismatch")
	ErrUnknown     = errors.New("upload unconfirmed, reconcile with Stat")
	ErrUnavailable = errors.New("storage unavailable")
	idPattern      = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
	hashPattern    = regexp.MustCompile(`^[a-f0-9]{64}$`)
	keyPattern     = regexp.MustCompile(`^[a-zA-Z0-9_.-]+$`)
)

type Store struct {
	base, bucket, key string
	client            *http.Client
}

var _ storage.BlobStore = (*Store)(nil)

// New accepts a dedicated project origin, optionally ending in /storage/v1.
// The caller owns endpoint/key binding and server-side authorization.
func New(endpoint, bucket, key string) (*Store, error) {
	u, e := url.Parse(endpoint)
	if e != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(endpoint, "?#%\\\r\n\t ") {
		return nil, ErrInvalid
	}
	if !idPattern.MatchString(bucket) || len(key) > 8192 || !keyPattern.MatchString(key) || strings.HasPrefix(key, "sb_publishable_") {
		return nil, ErrInvalid
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && net.ParseIP(u.Hostname()).IsLoopback()) {
		return nil, ErrInvalid
	}
	if port := u.Port(); port != "" {
		p, err := strconv.ParseUint(port, 10, 16)
		if err != nil || p == 0 {
			return nil, ErrInvalid
		}
	}
	if path := strings.TrimSuffix(u.Path, "/"); path != "" && path != "/storage/v1" {
		return nil, ErrInvalid
	}
	tr := &http.Transport{
		DialContext:         (&net.Dialer{Timeout: 4 * time.Second}).DialContext,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout: 5 * time.Second, ResponseHeaderTimeout: 10 * time.Second,
		IdleConnTimeout: 30 * time.Second, MaxConnsPerHost: 8,
		DisableCompression: true,
	}
	client := &http.Client{Transport: tr, Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Store{base: u.Scheme + "://" + u.Host + "/storage/v1/object/", bucket: bucket, key: key, client: client}, nil
}

// Avoid disclosing the key through ordinary fmt logging.
func (Store) String() string   { return "Supabase Storage" }
func (Store) GoString() string { return "Supabase Storage" }

func (s *Store) request(ctx context.Context, p, id string, upload *os.File, size int64) (*http.Response, error) {
	if !idPattern.MatchString(p) || !idPattern.MatchString(id) {
		return nil, ErrInvalid
	}
	method, path := http.MethodGet, "authenticated/"
	var body io.Reader
	if upload != nil {
		method, path = http.MethodPost, ""
		if size > 0 {
			body = io.NewSectionReader(upload, 0, size)
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base+path+s.bucket+"/"+p+"/"+id, body)
	if err != nil {
		return nil, ErrInvalid
	}
	req.Header.Set("apikey", s.key)
	if !strings.HasPrefix(s.key, "sb_secret_") {
		req.Header.Set("Authorization", "Bearer "+s.key)
	}
	req.Header.Set("Cache-Control", "no-store")
	if upload != nil {
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set("x-upsert", "false")
		req.ContentLength = size
	}
	res, err := s.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrUnavailable
	}
	return res, nil
}

func valid(o storage.Object) bool {
	return idPattern.MatchString(o.ProjectID) && idPattern.MatchString(o.ArtifactID) && hashPattern.MatchString(o.SHA256) && o.SizeBytes >= 0 && o.SizeBytes <= MaxBytes
}

// An anonymous temporary file lets a caller stream verified bytes even when
// the HTTP response does not carry a trusted digest. Unix closes it on exit.
func scratch() (*os.File, error) {
	f, err := os.CreateTemp("", "forge-blob-*")
	if err != nil {
		return nil, err
	}
	if err = os.Remove(f.Name()); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func copyDigest(ctx context.Context, dst io.Writer, r io.Reader, limit int64) (int64, string, error) {
	h := sha256.New()
	if err := ctx.Err(); err != nil {
		return 0, "", err
	}
	n, e := io.Copy(io.MultiWriter(dst, h), io.LimitReader(r, limit+1))
	if ctx.Err() != nil {
		return 0, "", ctx.Err()
	}
	if e != nil {
		return 0, "", ErrUnavailable
	}
	if n > limit {
		return 0, "", ErrMismatch
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

// Storage has both legacy 400 envelopes and newer 404 responses. Preserve
// missing-bucket and authorization errors as failures, not an absent artifact.
func missing(res *http.Response) bool {
	var detail struct{ Code, Error, Message string }
	_ = json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&detail)
	switch detail.Code {
	case "NoSuchKey", "NoSuchObject":
		return true
	case "":
		return strings.EqualFold(detail.Message, "object not found") || (res.StatusCode == 404 && detail.Message == "" && detail.Error == "")
	}
	return false
}

func (s *Store) read(ctx context.Context, p, id string, dst io.Writer, limit int64) (storage.Object, error) {
	var o storage.Object
	for attempt := 0; attempt < 2; attempt++ {
		res, err := s.request(ctx, p, id, nil, 0)
		if err != nil && !errors.Is(err, ErrUnavailable) {
			return o, err
		}
		if err == nil {
			if res.StatusCode == 200 {
				defer res.Body.Close()
				if res.ContentLength > limit || res.Header.Get("Content-Encoding") != "" {
					return o, ErrMismatch
				}
				n, sum, e := copyDigest(ctx, dst, res.Body, limit)
				if e != nil {
					return o, e
				}
				return storage.Object{ProjectID: p, ArtifactID: id, SizeBytes: n, SHA256: sum}, nil
			}
			if (res.StatusCode == 400 || res.StatusCode == 404) && missing(res) {
				res.Body.Close()
				return o, os.ErrNotExist
			}
			res.Body.Close()
			if res.StatusCode < 500 {
				return o, fmt.Errorf("%w (HTTP %d)", ErrUnavailable, res.StatusCode)
			}
		}
		if attempt == 0 {
			select {
			case <-ctx.Done():
				return o, ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	return o, ErrUnavailable
}

func (s *Store) Stat(ctx context.Context, p, id string) (storage.Object, error) {
	return s.read(ctx, p, id, io.Discard, MaxBytes)
}

func (s *Store) Open(ctx context.Context, o storage.Object) (io.ReadCloser, error) {
	if !valid(o) {
		return nil, ErrInvalid
	}
	f, e := scratch()
	if e != nil {
		return nil, e
	}
	actual, e := s.read(ctx, o.ProjectID, o.ArtifactID, f, o.SizeBytes)
	if e == nil && actual != o {
		e = ErrMismatch
	}
	if e == nil {
		_, e = f.Seek(0, io.SeekStart)
	}
	if e != nil {
		f.Close()
		return nil, e
	}
	return f, nil
}

func (s *Store) PutIfAbsent(ctx context.Context, o storage.Object, r io.Reader) error {
	if !valid(o) || r == nil {
		return ErrInvalid
	}
	f, e := scratch()
	if e != nil {
		return e
	}
	defer f.Close()
	n, sum, e := copyDigest(ctx, f, r, o.SizeBytes)
	if e != nil {
		return e
	}
	if n != o.SizeBytes || sum != o.SHA256 {
		return ErrMismatch
	}
	// One create attempt only. Read back the immutable path on success,
	// duplicate or ambiguous transport failure. Never follow redirects.
	res, e := s.request(ctx, o.ProjectID, o.ArtifactID, f, n)
	if e == nil {
		res.Body.Close()
		code := res.StatusCode
		mayExist := code >= 200 && code < 300 || code == 400 || code == 409 || code == 408 || code >= 500
		if !mayExist {
			return fmt.Errorf("%w (HTTP %d)", ErrUnavailable, code)
		}
	}
	actual, e := s.Stat(ctx, o.ProjectID, o.ArtifactID)
	if e != nil {
		// Not-found immediately after a write is not evidence that replay is safe.
		if errors.Is(e, os.ErrNotExist) {
			return ErrUnknown
		}
		return errors.Join(ErrUnknown, e)
	}
	if actual != o {
		return ErrMismatch
	}
	return nil
}
