package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"forge.local/worker/delivery"
)

func TestOperatorFlow(t *testing.T) {
	dir := t.TempDir()
	write := func(name, contents string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	src := write("sample", "sample")
	sha := fmt.Sprintf("%x", sha256.Sum256([]byte("sample")))
	profile := write("profile.json", fmt.Sprintf(`{"version":1,"projectId":"site","reviewer":"qa","publisher":"ops","steps":[{"kind":"deploy","target":%q}]}`, dir))
	base := fmt.Sprintf(`"projectId":"site","expiresAt":"2099-12-31T12:00:00Z","sha256":"%s"`, sha)
	review := write("review.json", `{"id":"a","owner":"qa",`+base+`}`)
	order := write("order.json", `{"id":"b","acceptanceId":"a","actions":["deploy"],"owner":"ops",`+base+`}`)
	state := filepath.Join(dir, "state")
	call := func(want int, cmd string, args ...string) string {
		t.Helper()
		var out, diagnostic bytes.Buffer
		got := run(t.Context(), append([]string{cmd, "-state", state}, args...), &out, &diagnostic)
		if got != want {
			t.Fatalf("%s exit %d: %s", cmd, got, diagnostic.String())
		}
		return out.String()
	}
	plan := []string{"-actor", "ops", "-profile", profile, "-order", order}
	deliver := append(plan, "-package", src)
	call(4, "deliver", deliver...)
	call(0, "accept", "-actor", "qa", "-profile", profile, "-order", review, "-package", src, "-reason", "approved by local reviewer")
	call(4, "deliver", "-actor", "qa", "-profile", profile, "-order", order, "-package", src)
	result := call(0, "deliver", deliver...)
	var r delivery.Record
	if err := json.Unmarshal([]byte(result), &r); err != nil || len(r.Receipts) != 1 || r.Receipts[0].Status != "confirmed" || !strings.Contains(result, `"operationId":`) {
		t.Fatal(result, err)
	}
	if result != call(0, "reconcile", plan...) || result != call(0, "status", "-project", "site", "-acceptance", "a") {
		t.Fatal("inconsistent readback")
	}
	write("sample", "tampered")
	call(5, "deliver", deliver...)
	for _, bad := range []string{`{"unknown":true}`, `{} {}`, `{"steps":[{"kind":"branch","Kind":"deploy"}]}`} {
		write("profile.json", bad)
		call(2, "deliver", deliver...)
	}
}

func TestCheckGitHubArguments(t *testing.T) {
	t.Setenv("FS_GITHUB_POLICY", "")
	cmd := []string{"check-github", "-access", "example", "-repository", "https://github.com/team/demo.git", "-base", "main"}
	for _, args := range [][]string{cmd[:5], append(cmd, "-state", "tmp"), append(cmd, "extra"), cmd} {
		var out, diagnostic bytes.Buffer
		code := run(t.Context(), args, &out, &diagnostic)
		if out.Len() != 0 || len(args) == len(cmd) && code != 1 || len(args) != len(cmd) && code != 2 {
			t.Fatalf("unexpected result for %v", args)
		}
	}
}
