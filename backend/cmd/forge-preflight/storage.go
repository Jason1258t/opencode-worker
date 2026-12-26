package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"

	"forge.local/blobhttp"
)

// Only tests supply a socket/HTTP transport. The CLI has no address override.
type endpoints struct {
	socket    string
	transport http.RoundTripper
}

var keyChars = regexp.MustCompile(`^[a-zA-Z0-9_.-]+$`)

func storageCredential(key, ref string) bool {
	if len(key) > 8192 || !keyChars.MatchString(key) {
		return false
	}
	if strings.HasPrefix(key, "sb_secret_") {
		return len(key) > len("sb_secret_")
	}
	parts := strings.Split(key, ".")
	if len(parts) != 3 || parts[0] == "" || parts[2] == "" {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	var claims struct{ Role, Ref string }
	// Reject obvious cross-project JWTs. The service validates the signature.
	return err == nil && json.Unmarshal(raw, &claims) == nil && claims.Role == "service_role" && claims.Ref == ref
}

func (c config) storage(ctx context.Context, e endpoints, env func(string) string) string {
	if !refPattern.MatchString(c.storageRef) || !segment.MatchString(c.project) || !segment.MatchString(c.bucket) || !segment.MatchString(c.artifact) || !digestPattern.MatchString(c.digest) {
		return "expectation_invalid"
	}
	base := "https://" + c.storageRef + ".supabase.co"
	url := strings.TrimSuffix(env("FS_STORAGE_ENDPOINT"), "/")
	if (url != base && url != base+"/storage/v1") || env("FS_STORAGE_BUCKET") != c.bucket {
		return "destination_mismatch"
	}
	key := env("FS_STORAGE_KEY")
	if !storageCredential(key, c.storageRef) {
		return "credential_invalid"
	}
	transport := e.transport
	if transport == nil {
		tr := &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}, DisableCompression: true}
		defer tr.CloseIdleConnections()
		transport = tr
	}
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	get := func(path string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/storage/v1/"+path, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("apikey", key)
		if !strings.HasPrefix(key, "sb_secret_") {
			req.Header.Set("Authorization", "Bearer "+key)
		}
		req.Header.Set("Cache-Control", "no-store")
		return client.Do(req)
	}
	bucket, err := get("bucket/" + c.bucket)
	if err != nil {
		return "bucket_unreachable"
	}
	defer bucket.Body.Close()
	if bucket.StatusCode != 200 {
		return "bucket_unconfirmed"
	}
	var info struct {
		ID     string
		Public *bool
	}
	data, err := io.ReadAll(io.LimitReader(bucket.Body, 65537))
	if err != nil || len(data) > 65536 || json.Unmarshal(data, &info) != nil || info.ID != c.bucket || info.Public == nil {
		return "bucket_unconfirmed"
	}
	if *info.Public {
		return "bucket_public"
	}
	obj, err := get("object/authenticated/" + c.bucket + "/" + c.project + "/" + c.artifact)
	if err != nil {
		return "object_unreachable"
	}
	defer obj.Body.Close()
	if obj.StatusCode != 200 || obj.Header.Get("Content-Encoding") != "" || obj.Header.Get("Content-Range") != "" {
		return "object_unconfirmed"
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(obj.Body, blobhttp.MaxBytes+1))
	if err != nil || n > blobhttp.MaxBytes || (obj.ContentLength >= 0 && n != obj.ContentLength) {
		return "object_incomplete"
	}
	if hex.EncodeToString(h.Sum(nil)) != c.digest {
		return "sha256_mismatch"
	}
	return "ok"
}
