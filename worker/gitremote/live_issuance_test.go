//go:build github_acceptance

package gitremote

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"forge.local/worker/strictjson"
)

// This test deliberately withholds a real GitHub response from the application.
// Only the observer sees the new, read-only credential, solely to revoke it.
// A failed reconciliation leaves the installation's normal barrier intact.
func TestLiveLostIssuance(t *testing.T) {
	id, repo := os.Getenv("FS_ACCEPT_ACCESS"), os.Getenv("FS_ACCEPT_REPO")
	a, err := Lookup(id, repo)
	if err != nil || a.App == nil || os.Getenv("FS_ACCEPT_ISSUANCE") != fmt.Sprintf("revoke:%d:%d", a.App.InstallationID, a.App.RepositoryID) {
		t.Fatal("missing explicit installation and repository consent")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	if os.Getenv("FS_ACCEPT_READBACK") == "1" {
		_, err := a.App.issue(ctx, a.slug(), "read", appTransport(func(r *http.Request) (*http.Response, error) {
			r.Body.Close()
			t.Fatal("second request reached transport")
			return nil, io.ErrUnexpectedEOF
		}))
		if !errors.Is(err, ErrAppTokenUnknown) {
			t.Fatal("barrier not preserved")
		}
		return
	}
	name := filepath.Join(os.Getenv("FS_GITHUB_STATE"), fmt.Sprintf("issuance-%d-%d.pending", a.App.InstallationID, a.App.RepositoryID))
	if _, err := os.Lstat(name); !os.IsNotExist(err) {
		t.Fatal("existing or unreadable intent")
	}
	if err := a.installation(ctx, a.client()); err != nil {
		t.Fatal("installation check failed")
	}
	client := a.client()
	defer client.CloseIdleConnections()
	var observed string
	var marker os.FileInfo
	calls := 0
	lost := appTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls != 1 {
			t.Fatal("unexpected second request")
		}
		marker, err = os.Lstat(name)
		if err != nil || !marker.Mode().IsRegular() || !a.authorized(false) {
			t.Fatal("unsafe intent")
		}
		resp, e := client.Transport.RoundTrip(r)
		if e != nil {
			return nil, io.ErrUnexpectedEOF
		}
		defer resp.Body.Close()
		if resp.StatusCode != 201 {
			t.Fatalf("issuer HTTP %d, inspect barrier", resp.StatusCode)
		}
		raw, e := io.ReadAll(io.LimitReader(resp.Body, strictjson.MaxBytes+1))
		defer clear(raw)
		if e != nil {
			t.Fatal("lost response before observer")
		}
		observed, e = a.App.checkToken(raw, a.slug(), appScope("read"), time.Now())
		if e != nil {
			t.Fatal("observer could not validate credential")
		}
		return nil, io.ErrUnexpectedEOF
	})
	got, issueErr := a.App.issue(ctx, a.slug(), "read", lost)
	if observed == "" || marker == nil {
		t.Fatal("no validated issuance, inspect barrier")
	}
	status := func(method, path string) int {
		req, e := http.NewRequestWithContext(ctx, method, "https://api.github.com/installation/"+path, nil)
		if e != nil {
			t.Fatal("invalid request")
		}
		req.Header.Set("Authorization", "Bearer "+observed)
		req.Header.Set("X-GitHub-Api-Version", "2026-03-10")
		res, e := client.Do(req)
		if e != nil {
			return 0
		}
		res.Body.Close()
		return res.StatusCode
	}
	revoked := status("DELETE", "token")
	denied := status("GET", "repositories")
	observed = ""
	if revoked != 204 || denied != 401 {
		t.Fatalf("revoke HTTP %d, readback HTTP %d, retain barrier", revoked, denied)
	}
	if got != "" || !errors.Is(issueErr, ErrAppTokenUnknown) || calls != 1 {
		t.Fatal("unknown outcome not preserved")
	}
	child := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestLiveLostIssuance$")
	child.Env = append(os.Environ(), "FS_ACCEPT_READBACK=1")
	if child.Run() != nil {
		t.Fatal("second process did not confirm barrier")
	}
	current, err := os.Lstat(name)
	if err != nil || !os.SameFile(marker, current) {
		t.Fatal("intent changed")
	}
	// This is the observer's own intent and the token has been confirmed revoked.
	// Keep the marker as evidence. Never clear a pre-existing or different one.
	dir, err := os.Open(filepath.Dir(name))
	if err != nil {
		t.Fatal("open state")
	}
	defer dir.Close()
	archive := fmt.Sprintf("%s.revoked-%d", name, time.Now().UnixNano())
	if os.Link(name, archive) != nil || dir.Sync() != nil {
		t.Fatal("archive intent")
	}
	current, err = os.Lstat(name)
	if err != nil || !os.SameFile(marker, current) || os.Remove(name) != nil || dir.Sync() != nil {
		t.Fatal("inspect reconciled marker")
	}
	t.Log("issuance=201 application=unknown revoke=204 readback=401 restart=blocked requests=1 marker=archived")
}
