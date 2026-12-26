package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalDeliveryPlan(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "repo", ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, content string) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	modules := `modules:
  - {id: delivery, enabled: true, configFile: plan.json}
  - {id: contractor, enabled: true, configFile: contractor.yaml}`
	load := func(mods string) Config {
		t.Helper()
		c, err := Load(write("worker.yaml", strings.Replace(string(defaults), "modules: []", mods, 1)))
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	write("contractor.yaml", `version: 1
projectId: site
repository: ./repo
commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
isolation: trusted
timeoutMs: 20000
paths: [answer.txt]
argv: [/usr/bin/tee, answer.txt]
verifyArgv: [/usr/bin/grep, ACCEPT, answer.txt]
`)
	plan := fmt.Sprintf(`{"version":1,"projectId":"site","reviewer":"qa","publisher":"release","steps":[{"kind":"branch","target":%q,"ref":"results/site"}]}`, filepath.Join(dir, "remote.git"))
	write("plan.json", plan)
	c := load(modules)
	execution, _, err := c.Doctor(false)
	if err != nil || execution.Delivery == nil || execution.Delivery.Identity() == "" {
		t.Fatal("missing gate", err)
	}
	if _, err := os.Stat(c.Worker.DataDir); !os.IsNotExist(err) {
		t.Fatal("doctor created a journal")
	}
	chain := fmt.Sprintf(`{"version":1,"projectId":"site","reviewer":"qa","publisher":"release","chain":{"baseCommit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"steps":[{"kind":"merge","target":%q,"ref":"work"}]}`, filepath.Join(dir, "remote.git"))
	write("plan.json", chain)
	if execution, _, err := c.Doctor(false); err != nil || execution.Delivery == nil || !execution.Delivery.ChainEnabled() {
		t.Fatal("chain unavailable", err)
	}
	for _, bad := range []string{
		strings.Replace(chain, strings.Repeat("a", 40), strings.Repeat("b", 40), 1),
		strings.Replace(plan, "site", "another", 1),
		strings.Replace(plan, `"version"`, `"Version":1,"version"`, 1),
		strings.Replace(plan, `"steps"`, `"patch":{"baseCommit":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","files":{"answer.txt":"deleted"}},"steps"`, 1),
		strings.Replace(plan, "branch", "pr", 1),
	} {
		write("plan.json", bad)
		if _, _, err := c.Doctor(false); err == nil {
			t.Fatal("accepted invalid delivery plan", bad)
		}
	}
	write("plan.json", plan)
	write("repo/plan.json", plan)
	for _, bad := range []string{strings.Split(modules, "\n  - {id: contractor")[0], strings.Replace(modules, "plan.json", "repo/plan.json", 1)} {
		if _, _, err := load(bad).Doctor(false); err == nil {
			t.Fatal("accepted unbound delivery", bad)
		}
	}
	disabled := load(strings.Replace(modules, "enabled: true", "enabled: false", 1))
	if p, _, err := disabled.Doctor(false); err != nil || p.Delivery != nil {
		t.Fatal("disabled module", err)
	}
}
