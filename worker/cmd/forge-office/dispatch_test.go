package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"forge.local/worker/office"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOperatorPlan(t *testing.T) {
	tmp := t.TempDir()
	plan := filepath.Join(tmp, "plan.json")
	set := func(uid int) {
		data := fmt.Sprintf(`{"uid":%d,"project":"site","supervisor":"supervisor","bindings":[{"actor":"alice","kind":"documentation","subject":"health","adapter":"order-audit"}],"audits":[{"id":"health","actor":"alice","everySeconds":3600}]}`, uid)
		if e := os.WriteFile(plan, []byte(data), 0600); e != nil {
			t.Fatal(e)
		}
	}
	args := []string{"-dir", filepath.Join(tmp, "db"), "-config", "../../office/example.json", "-dispatch", plan, "-actor", "supervisor"}
	check := func(want error) office.DispatchResult {
		t.Helper()
		var b bytes.Buffer
		e := run(args, strings.NewReader(""), &b)
		if !errors.Is(e, want) {
			t.Fatalf("got %v want %v", e, want)
		}
		var r office.DispatchResult
		if e == nil {
			if e = json.Unmarshal(b.Bytes(), &r); e != nil {
				t.Fatal(e)
			}
		} else if b.Len() != 0 {
			t.Fatal("data on error")
		}
		return r
	}
	set(os.Geteuid() + 1)
	check(office.ErrDenied)
	set(os.Geteuid())
	if r := check(nil); len(r.Audits) != 1 || len(r.Submitted) != 1 {
		t.Fatal(r)
	}
	if r := check(nil); len(r.Submitted) != 0 {
		t.Fatal(r)
	}
	args[len(args)-1] = "alice"
	check(office.ErrDenied)
	args[len(args)-1] = "supervisor"
	if e := os.Chmod(plan, 0666); e != nil {
		t.Fatal(e)
	}
	check(office.ErrDenied)
}
