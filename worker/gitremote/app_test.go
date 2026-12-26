package gitremote

import (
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
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type appTransport func(*http.Request) (*http.Response, error)

func (f appTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func testApp(t *testing.T, pkcs8 bool) (App, *rsa.PrivateKey) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	block := pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)}
	if pkcs8 {
		block.Type = "PRIVATE KEY"
		block.Bytes, err = x509.MarshalPKCS8PrivateKey(key)
		if err != nil {
			t.Fatal(err)
		}
	}
	a := App{ClientID: "Iv1.fixture", InstallationID: 17, RepositoryID: 23, PrivateKey: filepath.Join(t.TempDir(), "app.pem")}
	if err = os.WriteFile(a.PrivateKey, pem.EncodeToMemory(&block), 0600); err != nil {
		t.Fatal(err)
	}
	if err = a.Validate(); err != nil {
		t.Fatal(err)
	}
	return a, key
}

func TestAppPrivateFile(t *testing.T) {
	a, _ := testApp(t, true)
	for _, bad := range []App{
		{a.ClientID, 0, a.RepositoryID, a.PrivateKey},
		{a.ClientID, a.InstallationID, 0, a.PrivateKey},
		{"bad\n", a.InstallationID, a.RepositoryID, a.PrivateKey},
		{a.ClientID, a.InstallationID, a.RepositoryID, "relative.pem"},
	} {
		if bad.Validate() == nil {
			t.Fatal("invalid configuration accepted")
		}
	}
	if err := os.Symlink(a.PrivateKey, a.PrivateKey+".link"); err != nil {
		t.Fatal(err)
	}
	linked := a
	linked.PrivateKey += ".link"
	if linked.Validate() == nil {
		t.Fatal("symlink accepted")
	}
	if err := os.Chmod(a.PrivateKey, 0644); err != nil {
		t.Fatal(err)
	}
	if a.Validate() == nil {
		t.Fatal("readable by other users")
	}
	if err := os.Chmod(a.PrivateKey, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(a.PrivateKey, a.PrivateKey+".another"); err != nil {
		t.Fatal(err)
	}
	if a.Validate() == nil {
		t.Fatal("hard link accepted")
	}
	if err := os.Remove(a.PrivateKey + ".another"); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(a.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range [][]byte{append(body, body...), []byte("malformed"), make([]byte, 17<<10)} {
		if err = os.WriteFile(a.PrivateKey, data, 0600); err != nil {
			t.Fatal(err)
		}
		if a.Validate() == nil {
			t.Fatal("invalid key accepted")
		}
	}
}

func appReply(now time.Time, resource, level string) map[string]any {
	return map[string]any{
		"token":                "ghs_17_a.b.c",
		"expires_at":           now.Add(time.Hour).UTC(),
		"permissions":          map[string]string{resource: level, "metadata": "read"},
		"repository_selection": "selected",
		"repositories":         []map[string]any{{"id": 23, "full_name": "team/demo", "other": "ignored"}},
	}
}
func appJSON(t *testing.T, x any) []byte {
	t.Helper()
	data, err := json.Marshal(x)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func appState(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_GITHUB_STATE", dir)
	return dir
}

func TestAppIssue(t *testing.T) {
	appState(t)
	a, key := testApp(t, false)
	for action, scope := range map[string]map[string]string{
		"read":     {"contents": "read"},
		"push":     {"contents": "write"},
		"pr-read":  {"pull_requests": "read"},
		"pr-write": {"pull_requests": "write", "contents": "read"},
	} {
		t.Run(action, func(t *testing.T) {
			calls := 0
			token, err := a.issue(t.Context(), "team/demo", action, appTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				now := time.Now()
				deadline, ok := r.Context().Deadline()
				if !ok || deadline.After(now.Add(12*time.Second)) || r.Method != "POST" || r.URL.String() != "https://api.github.com/app/installations/17/access_tokens" || r.GetBody != nil || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-GitHub-Api-Version") == "" {
					t.Fatal("wrong request")
				}
				parts := strings.Split(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), ".")
				if len(parts) != 3 || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
					t.Fatal("missing JWT")
				}
				decode := base64.RawURLEncoding.DecodeString
				hdr, err := decode(parts[0])
				if err != nil || string(hdr) != `{"alg":"RS256","typ":"JWT"}` {
					t.Fatal("invalid header")
				}
				claims, err := decode(parts[1])
				var payload struct {
					Iss      string
					Iat, Exp int64
				}
				if err != nil || json.Unmarshal(claims, &payload) != nil || payload.Iss != a.ClientID || payload.Iat > now.Unix()-59 || payload.Iat < now.Unix()-65 || payload.Exp <= now.Unix() || payload.Exp > now.Unix()+600 {
					t.Fatal("wrong claims")
				}
				sig, err := decode(parts[2])
				hash := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
				if err != nil || rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, hash[:], sig) != nil {
					t.Fatal("invalid JWT signature")
				}
				defer r.Body.Close()
				var body struct {
					IDs         []int64           `json:"repository_ids"`
					Permissions map[string]string `json:"permissions"`
				}

				if json.NewDecoder(r.Body).Decode(&body) != nil || !reflect.DeepEqual(body.IDs, []int64{23}) || !reflect.DeepEqual(body.Permissions, scope) {
					t.Fatal("unexpected privileges")
				}
				reply := appReply(now, "metadata", "read")
				for k, v := range scope {
					reply["permissions"].(map[string]string)[k] = v
				}
				data := appJSON(t, reply)
				return &http.Response{StatusCode: 201, Body: io.NopCloser(strings.NewReader(string(data)))}, nil
			}))
			if err != nil || token != "ghs_17_a.b.c" || calls != 1 {
				t.Fatal("issuance failed")
			}
		})
	}
}

func TestAppRejectScopeDrift(t *testing.T) {
	a := App{RepositoryID: 23}
	now := time.Now()
	for field, values := range map[string][]any{
		"token":                {"", "ghs_key\nX-Test: injected"},
		"expires_at":           {now.Add(-time.Minute), now.Add(2 * time.Hour)},
		"repository_selection": {"all", nil},
		"repositories":         {[]any{}, []any{map[string]any{"id": 23, "full_name": "team/fork"}}, []any{map[string]any{"id": 24, "full_name": "team/demo"}}, []any{map[string]any{"id": 23, "full_name": "team/demo"}, map[string]any{"id": 24, "full_name": "team/other"}}},
		"permissions":          {map[string]string{"contents": "write"}, map[string]string{"pull_requests": "read"}, map[string]string{"contents": "read", "metadata": "write"}, map[string]string{"contents": "read", "issues": "write"}},
	} {
		for _, value := range values {
			reply := appReply(now, "contents", "read")
			reply[field] = value
			if token, err := a.checkToken(appJSON(t, reply), "team/demo", appScope("read"), now); token != "" || !errors.Is(err, ErrAppTokenUnknown) {
				t.Fatalf("invalid %s accepted", field)
			}
		}
	}
	data := appJSON(t, appReply(now, "contents", "read"))
	for _, invalid := range [][]byte{append([]byte(`{"token":"ghs_extra",`), data[1:]...), append(data, '{')} {
		if _, err := a.checkToken(invalid, "team/demo", appScope("read"), now); err == nil {
			t.Fatal("ambiguous response accepted")
		}
	}
}

func TestAppNoReplay(t *testing.T) {
	a, _ := testApp(t, true)
	for _, code := range []int{0, 201, 307, 403, 502} {
		appState(t)
		calls := 0
		token, err := a.issue(t.Context(), "team/demo", "pr-write", appTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			r.Body.Close()
			if code == 0 {
				return nil, errors.New("secret transport failure")
			}
			return &http.Response{StatusCode: code, Header: http.Header{"Location": {"https://example.invalid/"}}, Body: io.NopCloser(strings.NewReader("secret response"))}, nil
		}))
		want := ErrAppTokenUnknown
		if code == 403 {
			want = errAppDenied
		}
		if calls != 1 || token != "" || !errors.Is(err, want) || strings.Contains(err.Error(), "secret") {
			t.Fatalf("unsafe response for status %d", code)
		}
	}
	blocked := appTransport(func(*http.Request) (*http.Response, error) { t.Fatal("invalid request sent"); return nil, nil })
	if _, err := a.issue(t.Context(), "team/demo", "admin", blocked); err == nil {
		t.Fatal("unknown action")
	}
	if _, err := a.issue(t.Context(), "team/demo?token=x", "read", blocked); err == nil {
		t.Fatal("invalid slug")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := a.Token(ctx, "team/demo", "read"); err == nil {
		t.Fatal("cancelled context")
	}
}

func TestAppDurableIssuance(t *testing.T) {
	a, _ := testApp(t, true)
	dir := appState(t)
	calls := 0
	lost := appTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		r.Body.Close()
		return nil, errors.New("response lost")
	})
	for _, action := range []string{"read", "push", "pr-read", "pr-write"} {
		// A new instance has no in-memory state left by the previous call.
		reopened := App{a.ClientID, a.InstallationID, a.RepositoryID, a.PrivateKey}
		token, err := reopened.issue(t.Context(), "team/demo", action, lost)
		if !errors.Is(err, ErrAppTokenUnknown) || token != "" || calls != 1 {
			t.Fatalf("replayed after lost response: %s %d %v", action, calls, err)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatal("missing durable marker")
	}
	raw, err := os.ReadFile(filepath.Join(dir, entries[0].Name()))
	if err != nil || strings.Contains(string(raw), "Bearer") || strings.Contains(string(raw), a.PrivateKey) || strings.Contains(string(raw), "ghs_") {
		t.Fatal("invalid marker")
	}
}

func TestAppIssuanceCrash(t *testing.T) {
	a := App{InstallationID: 17, RepositoryID: 23}
	if os.Getenv("FORGE_TEST_ISSUANCE_CHILD") == "yes" {
		_, _ = a.withIssuance(t.Context(), "push", func(context.Context) (string, error) { os.Exit(17); return "", nil })
		t.Fatal("missing intent before request")
	}
	appState(t)
	child := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestAppIssuanceCrash$")
	child.Env = append(os.Environ(), "FORGE_TEST_ISSUANCE_CHILD=yes")
	var exit *exec.ExitError
	if !errors.As(child.Run(), &exit) || exit.ExitCode() != 17 {
		t.Fatal("did not reach issuance")
	}
	refuse := func(context.Context) (string, error) { t.Fatal("second request after crash"); return "", nil }
	if _, err := a.withIssuance(t.Context(), "read", refuse); !errors.Is(err, ErrAppTokenUnknown) {
		t.Fatal(err)
	}
	a.RepositoryID++
	if _, err := a.withIssuance(t.Context(), "read", func(context.Context) (string, error) { return "", errAppDenied }); !errors.Is(err, errAppDenied) {
		t.Fatal(err)
	}
	if _, err := a.withIssuance(t.Context(), "read", func(context.Context) (string, error) { return "ok", nil }); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FS_GITHUB_STATE", "")
	if _, err := a.withIssuance(t.Context(), "read", refuse); !errors.Is(err, errApp) {
		t.Fatal(err)
	}
}

func TestAppPrivatePullRequestScope(t *testing.T) {
	a := App{RepositoryID: 23}
	now := time.Now()
	for _, permissions := range []map[string]string{
		{"pull_requests": "write"},
		{"pull_requests": "read", "contents": "read"},
		{"pull_requests": "write", "contents": "write"},
		{"pull_requests": "write", "contents": "read", "actions": "read"},
	} {
		reply := appReply(now, "pull_requests", "write")
		reply["permissions"] = permissions
		if token, err := a.checkToken(appJSON(t, reply), "team/demo", appScope("pr-write"), now); token != "" || !errors.Is(err, ErrAppTokenUnknown) {
			t.Fatal("incorrect PR scope accepted")
		}
	}
}
