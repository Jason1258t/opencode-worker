// Package install builds a registered project's runtime settings. The caller
// selects the approved preset, origin and checkout. It never writes to the
// office ledger, delivery journal, or a running worker's state.
package install

import (
	"encoding/json"
	"path/filepath"

	"forge.local/worker/delivery"
	"forge.local/worker/gitremote"
	"forge.local/worker/internal/runner"
	"forge.local/worker/office"
	"forge.local/worker/projectprofile"
	"forge.local/worker/strictjson"
)

// New prepares a project in a private staging directory. Target paths in the
// runtime configuration always refer to its final location.
func New(stage, dir string, target gitremote.Binding, receipt, contractor []byte) error {
	id := target.Project
	var p runner.Profile
	if strictjson.Decode(contractor, &p) != nil || p.ProjectID != id || p.Repository != filepath.Join(dir, "repo") || p.Commit != target.Initial || filepath.Base(dir) != id {
		return projectprofile.ErrInvalid
	}
	plan := delivery.Profile{Version: 1, ProjectID: id, Reviewer: "qa", Publisher: "release", Chain: &delivery.ChainPolicy{BaseCommit: p.Commit}, Steps: []delivery.Step{{Kind: "merge", Target: filepath.Join(dir, "work.git"), Ref: "work"}}}
	b := projectprofile.Bundle{Receipt: receipt, Contractor: contractor}
	destination := "staging"
	if target.Head != "" {
		if target.AccessID == "" || !gitremote.ValidTarget(target.Base, target.Head) {
			return projectprofile.ErrInvalid
		}
		destination = "github"
		for _, kind := range []string{"branch", "pull_request"} {
			plan.Steps = append(plan.Steps, delivery.Step{Kind: kind, Target: plan.Steps[0].Target, Ref: target.Head})
		}
		b.Github, _ = json.Marshal(target)
	}
	if _, err := delivery.NewGate(dir, plan); err != nil {
		return err
	}
	roster := office.Config{Policies: map[string]office.Policy{id: {Destinations: []string{destination}}}, Projects: map[string]map[string]office.Member{id: {
		"coder": {Department: "engineering", Role: "contractor"}, "qa": {Department: "checks", Role: "acceptance"}, "release": {Department: "operations", Role: "delivery"}, "supervisor": {Department: "operations", Role: "supervisor"},
	}}}
	b.Roster, _ = json.Marshal(roster)
	b.Dispatch, _ = json.Marshal(map[string]string{"project": id, "contractor": "coder", "destination": destination, "contractorProfile": p.Digest()})
	b.Delivery, _ = json.Marshal(plan)
	return projectprofile.Prepare(stage, b)
}

// Edit keeps every dispatch setting, including manual approval, and pins the
// new Contractor identity. Previously issued work is never rebound by an edit.
func Edit(snapshot projectprofile.Snapshot, target gitremote.Binding, receipt, contractor []byte) (*projectprofile.Update, error) {
	var p runner.Profile
	var policy map[string]json.RawMessage
	var id string
	if strictjson.Decode(contractor, &p) != nil || p.ProjectID != target.Project || p.Commit != target.Initial ||
		snapshot.Decode("dispatch.json", &policy) != nil || json.Unmarshal(policy["project"], &id) != nil || id != p.ProjectID {
		return nil, projectprofile.ErrInvalid
	}
	if target.Head != "" {
		var binding gitremote.Binding
		if snapshot.Decode("github.json", &binding) != nil || binding != target {
			return nil, projectprofile.ErrInvalid
		}
	}
	policy["contractorProfile"], _ = json.Marshal(p.Digest())
	raw, err := json.Marshal(policy)
	if err != nil || strictjson.Decode(raw, &policy) != nil {
		return nil, projectprofile.ErrInvalid
	}
	return snapshot.Revision(receipt, contractor, raw)
}
