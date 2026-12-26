package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"forge.local/worker/office"
)

func TestOperator(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "office")
	invoke := func(actor, input string, want error) office.Result {
		t.Helper()
		var b bytes.Buffer
		err := run([]string{"-dir", dir, "-config", "../../office/example.json", "-actor", actor}, strings.NewReader(input), &b)
		if !errors.Is(err, want) {
			t.Fatalf("got %v want %v", err, want)
		}
		var r office.Result
		if want == nil {
			if err = json.Unmarshal(b.Bytes(), &r); err != nil {
				t.Fatal(err)
			}
		} else if b.Len() != 0 {
			t.Fatal("data on error")
		}
		return r
	}
	issue := `{"project":"site","action":"issue","id":"browser1","key":"ask1","kind":"capability","target":"browser","subject":"browser","attempt":"A123","deadline":"` + time.Now().UTC().Add(time.Hour).Format(time.RFC3339) + `","expected":"test access"}`
	if invoke("coder", issue, nil).Order.State != "issued" {
		t.Fatal("issue failed")
	}
	invoke("browser", `{"project":"site","action":"start","id":"browser1","key":"start1"}`, nil)
	if r := invoke("coder", issue, nil); r.Order.State != "running" || !r.Replay {
		t.Fatal(r)
	}
	invoke("alice", `{"project":"site","action":"show","id":"browser1"}`, office.ErrDenied)
	invoke("coder", `{"project":"site","action":"desk","actor":"editor"}`, office.ErrInvalid)
	invoke("alice", `{"project":"site","action":"desk"}{}`, office.ErrInvalid)
}
