package delivery

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

// HTTPRelease publishes immutable package bytes to one operator-pinned service.
// A profile alone can neither enable the transport nor redirect credentials.
type HTTPRelease struct {
	endpoint string
	token    string
	client   *http.Client
}

func validEndpoint(endpoint string) bool {
	u, err := url.Parse(endpoint)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(endpoint, "?#%\\\r\n\t ") || strings.HasSuffix(endpoint, "/") || strings.HasSuffix(u.Host, ":") {
		return false
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && net.ParseIP(u.Hostname()).IsLoopback()) {
		return false
	}
	if u.Path != "" && path.Clean(u.Path) != u.Path {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return false
		}
	}
	return true
}

func NewHTTPRelease(endpoint, token string) (*HTTPRelease, error) {
	if !validEndpoint(endpoint) || strings.ContainsAny(token, " \r\n\t") || len(token) > 8192 {
		return nil, ErrDenied
	}
	// No proxy, redirects, connection reuse or replayable request body. Each
	// operation gets one write attempt. Recovery always starts with a GET.
	tr := &http.Transport{
		DialContext:       (&net.Dialer{Timeout: 4 * time.Second}).DialContext,
		DisableKeepAlives: true, DisableCompression: true,
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
		MaxResponseHeaderBytes: 64 << 10,
	}
	client := &http.Client{Timeout: 15 * time.Second, Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &HTTPRelease{endpoint, token, client}, nil
}

func (*HTTPRelease) String() string   { return "HTTPRelease" }
func (*HTTPRelease) GoString() string { return "HTTPRelease" }

func (a *HTTPRelease) request(ctx context.Context, r Request, method string, data []byte) (*http.Response, error) {
	if a.client == nil || r.Kind != "release" || r.Target != a.endpoint || !id.MatchString(r.ProjectID) || !id.MatchString(r.Ref) || !digest.MatchString(r.OperationID) || !digest.MatchString(r.SHA256) {
		return nil, ErrDenied
	}
	endpoint := a.endpoint + "/" + r.ProjectID + "/" + r.Ref
	var body io.Reader
	if method == http.MethodPut {
		body = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return nil, ErrDenied
	}
	req.GetBody = nil
	if a.token != "" {
		req.Header.Set("Authorization", "Bearer "+a.token)
	}
	req.Header.Set("Cache-Control", "no-cache, no-store")
	if method == http.MethodPut {
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set("If-None-Match", "*")
		req.Header.Set("Idempotency-Key", r.OperationID)
		req.Header.Set("X-Forge-SHA256", r.SHA256)
	}
	res, err := a.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("release service unavailable")
	}
	return res, nil
}

func (a *HTTPRelease) Apply(ctx context.Context, r Request, data []byte) error {
	if len(data) > MaxBytes || sum(data) != r.SHA256 {
		return ErrDigest
	}
	res, err := a.request(ctx, r, http.MethodPut, data)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == 409 || res.StatusCode == 412 {
		return ErrConflict
	}
	if res.StatusCode != 201 {
		return fmt.Errorf("release PUT HTTP %d", res.StatusCode)
	}
	return nil
}

func (a *HTTPRelease) Inspect(ctx context.Context, r Request) (string, error) {
	res, err := a.request(ctx, r, http.MethodGet, nil)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode == 404 && res.Header.Get("X-Forge-Release") == "absent" {
		return "", nil
	}
	if res.StatusCode != 200 {
		return "", fmt.Errorf("release GET HTTP %d", res.StatusCode)
	}
	// Metadata must be read back from persistent storage, not echoed from GET.
	for key, want := range map[string]string{
		"X-Forge-Project": r.ProjectID, "X-Forge-Release": r.Ref,
		"X-Forge-Operation": r.OperationID, "X-Forge-SHA256": r.SHA256,
	} {
		got := res.Header.Values(key)
		if len(got) != 1 || got[0] != want {
			return "", ErrConflict
		}
	}
	if res.ContentLength > MaxBytes || res.Header.Get("Content-Encoding") != "" {
		return "", ErrConflict
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, MaxBytes+1))
	if err != nil {
		return "", errors.New("release readback interrupted")
	}
	if len(b) > MaxBytes || sum(b) != r.SHA256 {
		return "", ErrConflict
	}
	return "release " + r.ProjectID + "/" + r.Ref + " operation " + r.OperationID + " sha256 " + r.SHA256, nil
}
