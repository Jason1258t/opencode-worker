package gitremote

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"forge.local/worker/strictjson"
)

// AppCheck describes observations, not authorization for a future write.
type AppCheck struct {
	AccessID          string `json:"accessId"`
	Repository        string `json:"repository"`
	Base              string `json:"base"`
	Commit            string `json:"commit"`
	PublishConfigured bool   `json:"publishConfigured"`
}

var errInstallation = errors.New("github app: check installation ID, selected repositories, suspension and permissions")

func (a Access) installation(ctx context.Context, client *http.Client) error {
	jwt, err := a.App.jwt(time.Now())
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/repos/"+a.slug()+"/installation", nil)
	if err != nil {
		return errApp
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2026-03-10")
	req.Header.Set("Authorization", "Bearer "+jwt)
	res, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return fmt.Errorf("%w: %w", unavailable, context.DeadlineExceeded)
		}
		return unavailable
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("%w (HTTP %d)", errInstallation, res.StatusCode)
	}
	return a.verifyInstallation(res.Body)
}

// CheckApp uses the same policy, issuance barrier and Git credential helper
// as registration. Never use an operator's current checkout for ls-remote.
func CheckApp(ctx context.Context, id, repository, base, expected string) (AppCheck, error) {
	var zero AppCheck
	if !validRef(base) || expected != "" && !sha.MatchString(expected) {
		return zero, ErrConflict
	}
	a, err := Lookup(id, repository)
	if err != nil || a.App == nil {
		return zero, errApp
	}
	ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	if err = a.installation(ctx, a.client()); err != nil {
		return zero, fmt.Errorf("installation lookup: %w", err)
	}
	dir, err := os.MkdirTemp("", "forge-github-check-")
	if err != nil {
		return zero, fmt.Errorf("temporary Git directory: %w", unavailable)
	}
	defer os.Remove(dir)
	target := "refs/heads/" + base
	out, err := a.git(ctx, dir, "ls-remote", "--heads", "@remote", target)
	if err != nil {
		return zero, refReadError(ctx, err)
	}
	commit, err := checkedRef(out, target, expected)
	if err != nil {
		return zero, err
	}
	return AppCheck{a.ID, a.Repository, base, commit, a.CanPublish}, nil
}

func checkedRef(out, target, expected string) (string, error) {
	commit, ref, ok := strings.Cut(out, "\t")
	if !ok || ref != target || !sha.MatchString(commit) || expected != "" && commit != expected {
		return "", ErrConflict
	}
	return commit, nil
}

func (a Access) verifyInstallation(body io.Reader) error {
	raw, err := io.ReadAll(io.LimitReader(body, strictjson.MaxBytes+1))
	var fields map[string]json.RawMessage
	var v struct {
		ID          int64             `json:"id"`
		Selection   string            `json:"repository_selection"`
		Suspended   json.RawMessage   `json:"suspended_at"`
		Permissions map[string]string `json:"permissions"`
	}
	if err != nil || strictjson.Decode(raw, &fields) != nil || json.Unmarshal(raw, &v) != nil ||
		v.ID != a.App.InstallationID || v.Selection != "selected" || string(v.Suspended) != "null" || v.Permissions["metadata"] != "read" {
		return errInstallation
	}
	contents := v.Permissions["contents"]
	if contents != "read" && contents != "write" || a.CanPublish && (contents != "write" || v.Permissions["pull_requests"] != "write") {
		return errInstallation
	}
	return nil
}

func refReadError(ctx context.Context, err error) error {
	// The issuance barrier takes precedence over a parent timeout.
	// Git only returns unavailable after receiving a validated token.
	if errors.Is(err, unavailable) {
		if ctx.Err() != nil {
			return fmt.Errorf("git ls-remote: %w", ctx.Err())
		}
		return fmt.Errorf("git ls-remote: %w", err)
	}
	return fmt.Errorf("read token: %w", err)
}
