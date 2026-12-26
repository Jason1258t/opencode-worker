package gitremote

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"forge.local/worker/strictjson"
)

// App is trusted operator configuration. PrivateKey is a file path, not PEM.
type App struct {
	ClientID       string `json:"clientId"`
	InstallationID int64  `json:"installationId"`
	RepositoryID   int64  `json:"repositoryId"`
	PrivateKey     string `json:"privateKey"`
}

var (
	errApp       = errors.New("github app: invalid configuration or request")
	errAppDenied = errors.New("github app: token request rejected")
	// ErrAppTokenUnknown means a token may exist, but no usable response was
	// confirmed. Do not retry issuance as part of this operation.
	ErrAppTokenUnknown = errors.New("github app: token issuance unconfirmed")
	appClientID        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	appSlug            = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$`)
	// GitHub supports both opaque and stateless installation tokens.
	appToken = regexp.MustCompile(`^ghs_[A-Za-z0-9._-]+$`)
)

func (a App) Validate() error {
	_, err := a.key()
	return err
}

func (a App) key() (*rsa.PrivateKey, error) {
	if !appClientID.MatchString(a.ClientID) || a.InstallationID <= 0 || a.RepositoryID <= 0 ||
		!filepath.IsAbs(a.PrivateKey) || filepath.Clean(a.PrivateKey) != a.PrivateKey {
		return nil, errApp
	}
	// Check the opened descriptor. A prior Lstat followed by a separate read
	// would allow a swapped file or a blocking FIFO during key rotation.
	f, err := os.OpenFile(a.PrivateKey, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, errApp
	}
	defer f.Close()
	info, err := f.Stat()
	const maxKey = 16 << 10
	if err != nil || info.Mode() != 0600 || info.Size() < 1 || info.Size() > maxKey {
		return nil, errApp
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() || stat.Nlink != 1 {
		return nil, errApp
	}
	data, err := io.ReadAll(io.LimitReader(f, maxKey+1))
	defer clear(data)
	if err != nil || int64(len(data)) != info.Size() || !bytes.HasPrefix(data, []byte("-----BEGIN ")) {
		return nil, errApp
	}
	b, rest := pem.Decode(data)
	if b == nil || len(b.Headers) != 0 || len(bytes.TrimSpace(rest)) != 0 || bytes.Count(data, []byte("-----BEGIN ")) != 1 {
		return nil, errApp
	}
	defer clear(b.Bytes)
	var key *rsa.PrivateKey
	switch b.Type {
	case "RSA PRIVATE KEY":
		key, err = x509.ParsePKCS1PrivateKey(b.Bytes)
	case "PRIVATE KEY":
		var parsed any
		parsed, err = x509.ParsePKCS8PrivateKey(b.Bytes)
		key, _ = parsed.(*rsa.PrivateKey)
	}
	if err != nil || key == nil || key.N.BitLen() < 2048 || key.Validate() != nil {
		return nil, errApp
	}
	return key, nil
}

func (a App) jwt(now time.Time) (string, error) {
	key, err := a.key()
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding.EncodeToString
	claims, err := json.Marshal(map[string]any{"iss": a.ClientID, "iat": now.Unix() - 60, "exp": now.Unix() + 300})
	if err != nil {
		return "", errApp
	}
	payload := enc([]byte(`{"alg":"RS256","typ":"JWT"}`)) + "." + enc(claims)
	digest := sha256.Sum256([]byte(payload))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		return "", errApp
	}
	return payload + "." + enc(signature), nil
}

func appScope(action string) map[string]string {
	switch action {
	case "read":
		return map[string]string{"contents": "read"}
	case "push":
		return map[string]string{"contents": "write"}
	case "pr-read":
		return map[string]string{"pull_requests": "read"}
	case "pr-write":
		// GitHub must be able to resolve both refs when creating a PR
		// in a private repository. No permission to update refs is needed.
		return map[string]string{"pull_requests": "write", "contents": "read"}
	}
	return nil
}

const tokenRequestTimeout = 12 * time.Second

// Token requests a new installation token for a single operation. The caller
// must establish its own authorization before supplying the slug and action.
// A bounded caller must leave a full tokenRequestTimeout before dispatch.
// ErrAppTokenUnknown takes precedence over cancellation for a pending issue.
func (a App) Token(ctx context.Context, slug, permission string) (string, error) {
	transport := &http.Transport{TLSHandshakeTimeout: 6 * time.Second, ResponseHeaderTimeout: 10 * time.Second, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	return a.issue(ctx, slug, permission, transport)
}

func (a App) issue(ctx context.Context, slug, action string, transport http.RoundTripper) (string, error) {
	scope := appScope(action)
	if len(scope) == 0 || !appSlug.MatchString(slug) || strings.Contains(slug, "..") {
		return "", errApp
	}
	jwt, err := a.jwt(time.Now())
	if err != nil {
		return "", err
	}
	data, err := json.Marshal(map[string]any{"repository_ids": []int64{a.RepositoryID}, "permissions": scope})
	if err != nil {
		return "", errApp
	}
	url := "https://api.github.com/app/installations/" + strconv.FormatInt(a.InstallationID, 10) + "/access_tokens"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(data))
	if err != nil {
		return "", errApp
	}
	req.GetBody = nil
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-GitHub-Api-Version", "2026-03-10")
	req.Header.Set("Authorization", "Bearer "+jwt)
	return a.withIssuance(ctx, action, func(post context.Context) (string, error) {
		return a.exchangeToken(req.WithContext(post), transport, slug, scope)
	})
}

func (a App) exchangeToken(req *http.Request, transport http.RoundTripper, slug string, scope map[string]string) (string, error) {
	// A single RoundTrip cannot follow a redirect with the bearer header.
	res, err := transport.RoundTrip(req)
	if err != nil {
		return "", ErrAppTokenUnknown
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusCreated:
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusTooManyRequests:
		return "", errAppDenied
	default:
		return "", ErrAppTokenUnknown
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, strictjson.MaxBytes+1))
	defer clear(raw)
	if err != nil {
		return "", ErrAppTokenUnknown
	}
	return a.checkToken(raw, slug, scope, time.Now())
}

func (a App) checkToken(raw []byte, slug string, scope map[string]string, now time.Time) (string, error) {
	var reply struct {
		Token        string            `json:"token"`
		Expires      time.Time         `json:"expires_at"`
		Selection    string            `json:"repository_selection"`
		Permissions  map[string]string `json:"permissions"`
		Repositories []struct {
			ID       int64  `json:"id"`
			FullName string `json:"full_name"`
		} `json:"repositories"`
	}
	// Reject ambiguous keys at any depth while allowing unrelated GitHub
	// metadata in the repository object.
	var fields map[string]json.RawMessage
	if strictjson.Decode(raw, &fields) != nil || json.Unmarshal(raw, &reply) != nil ||
		!appToken.MatchString(reply.Token) || len(reply.Token) > 16384 ||
		!reply.Expires.After(now) || reply.Expires.After(now.Add(61*time.Minute)) ||
		reply.Selection != "selected" || len(reply.Repositories) != 1 ||
		reply.Repositories[0].ID != a.RepositoryID || reply.Repositories[0].FullName != slug ||
		len(scope) == 0 {
		return "", ErrAppTokenUnknown
	}
	for k, v := range scope {
		if reply.Permissions[k] != v {
			return "", ErrAppTokenUnknown
		}
	}
	for k, v := range reply.Permissions {
		if _, ok := scope[k]; !ok && !(k == "metadata" && v == "read") {
			return "", ErrAppTokenUnknown
		}
	}
	return reply.Token, nil
}
