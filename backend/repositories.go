package backend

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"reflect"
	"regexp"
	"slices"

	ts "forge.local/contracts/taskservice/v1"
)

// Match the contractor's exclusions even on case-insensitive filesystems.
var protectedFile = regexp.MustCompile(`(?i)(^|/)(\.env($|\.)|id_(rsa|ed25519)|credentials|[^/]*\.(key|pem|p12)$)`)

// Only match token prefixes at a boundary, so e.g. task-management-toolkit
// is a valid repository name.
var repositoryToken = regexp.MustCompile(`(?i)(^|[^a-z0-9])(sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]+|github_pat_[a-z0-9_]+)`)

func safeRepository(profile object) bool {
	if field(profile, "remoteBranch") == field(profile, "branch") {
		return false
	}
	for _, key := range []string{"repository", "accessId", "remoteBranch", "branch"} {
		if repositoryToken.MatchString(field(profile, key)) {
			return false
		}
	}
	for _, path := range profile["paths"].([]any) {
		if protectedFile.MatchString(path.(string)) {
			return false
		}
	}
	return true
}

func (q *request) canReadAccess(id string) bool {
	return id == "" || q.allowed(Access{Operation: "listRepositoryAccess"}) &&
		q.allowed(Access{Operation: "listRepositoryAccess", RepositoryAccess: id})
}

func (q *request) canConnect() bool {
	if !q.canReadAccess(q.RepositoryAccess) {
		return false
	}
	if q.RemoteBranch == "" {
		return true
	}
	a := q.Access
	a.Operation = "publishRepository"
	return q.allowed(a)
}

// Normalize typed adapter records into private JSON values before filtering.
// Never return raw Git diagnostics or unvalidated adapter fields to the panel.
func repositoryResult(value any, model string) (object, error) {
	raw, err := json.Marshal(value)
	if err != nil || len(raw) > 4<<20 {
		return nil, ts.ErrUnavailable
	}
	out, err := decode(raw, model)
	if err != nil {
		return nil, ts.ErrUnavailable
	}
	return out, nil
}

func (q *request) repositories() (any, error) {
	profiles := q.cfg.Modules.RepositoryProfiles
	if profiles == nil {
		return nil, ts.ErrUnavailable
	}
	canList := q.allowed(Access{Operation: "listRoutes"})
	visible := func(route string) bool {
		return canList && q.allowed(Access{Operation: "listRoutes", Route: route})
	}
	if q.Operation == "connectRepository" && (!visible(q.Route) || !q.canConnect()) {
		return nil, denied
	}

	value, err := profiles.List(q.Context)
	if err != nil {
		return nil, ts.ErrUnavailable
	}
	page, err := repositoryResult(value, "RepositoryProfilePage")
	if err != nil {
		return nil, err
	}
	accesses := map[string]object{}
	if rows, ok := page["accesses"].([]any); ok {
		for _, entry := range rows {
			row := entry.(object)
			id := field(row, "id")
			if accesses[id] != nil || repositoryToken.MatchString(id) || repositoryToken.MatchString(field(row, "repository")) {
				return nil, ts.ErrUnavailable
			}
			accesses[id] = row
		}
		if q.Operation == "listRepositoryProfiles" {
			page["accesses"] = slices.DeleteFunc(rows, func(entry any) bool {
				return !q.canReadAccess(field(entry.(object), "id"))
			})
		}
	}
	environments := map[string]object{}
	for _, entry := range page["environments"].([]any) {
		env := entry.(object)
		id := field(env, "id")
		if environments[id] != nil || sensitive.MatchString(field(env, "name")) {
			return nil, ts.ErrUnavailable
		}
		environments[id] = env
		if q.Operation == "listRepositoryProfiles" {
			env["routes"] = slices.DeleteFunc(env["routes"].([]any), func(route any) bool {
				return !visible(route.(string))
			})
		}
	}
	projects := map[string]object{}
	items := page["items"].([]any)
	for _, entry := range items {
		profile := entry.(object)
		id := field(profile, "projectId")
		if projects[id] != nil || !safeRepository(profile) {
			return nil, ts.ErrUnavailable
		}
		projects[id] = profile
	}
	// If an alias is revoked or reassigned, the new scope does not grant
	// access to the old repository URL.
	readable := func(p object) bool {
		id := field(p, "accessId")
		return id == "" || q.canReadAccess(id) && accesses[id]["repository"] == p["repository"]
	}
	if q.Operation == "listRepositoryProfiles" {
		page["items"] = slices.DeleteFunc(items, func(entry any) bool {
			p := entry.(object)
			a := Access{Operation: q.Operation, Project: field(p, "projectId"), Route: field(p, "route"),
				RepositoryAccess: field(p, "accessId"), RemoteBranch: field(p, "remoteBranch")}
			return !q.allowed(a) || !visible(a.Route) || !readable(p)
		})
		return page, nil
	}

	if q.RepositoryAccess != "" {
		access := accesses[q.RepositoryAccess]
		if access == nil || access["repository"] != q.body["repository"] || q.RemoteBranch != "" && access["canPublish"] != true {
			return nil, denied
		}
	}
	existing := projects[q.Project]
	if existing != nil && (!visible(field(existing, "route")) || !readable(existing)) {
		return nil, denied
	}
	return q.connectRepository(existing, environments[field(q.body, "environment")])
}

func profileRevision(profile object) float64 {
	if rev, ok := profile["revision"].(float64); ok {
		return rev
	}
	return 1 // profiles created before versioned edits
}

func sameBinding(profile, input object) bool {
	for _, k := range []string{"projectId", "repository", "branch", "accessId", "remoteBranch"} {
		if profile[k] != input[k] {
			return false
		}
	}
	return true
}

func (q *request) connectRepository(existing, env object) (any, error) {
	// The adapter must fence concurrent changes and recognize the original
	// actor and key. A lost response can leave the next revision visible.
	expected, editing := q.body["revision"].(float64)
	if existing == nil && editing || existing != nil && !sameBinding(existing, q.body) {
		return nil, ts.ErrState
	}
	replay := existing != nil && matchesRepository(existing, q.body)
	if !replay {
		if existing != nil && (!editing || profileRevision(existing) != expected || expected == 9007199254740991) {
			return nil, ts.ErrState
		}
		if env == nil || !slices.Contains(env["checks"].([]any), q.body["check"]) ||
			!slices.Contains(env["routes"].([]any), q.body["route"]) {
			return nil, invalid
		}
	}
	// Retain the original intent even if an adapter mutates its input.
	input := maps.Clone(q.body)
	input["paths"] = slices.Clone(q.body["paths"].([]any))
	result, err := q.cfg.Modules.RepositoryProfiles.Connect(q.Context, q.actor, q.key, input)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return nil, ts.ErrUnknown
	}
	if errors.Is(err, ts.ErrConflict) {
		return nil, ts.ErrState
	}
	if err != nil {
		return nil, err
	}
	profile, err := repositoryResult(result, "RepositoryProfile")
	if err != nil || !safeRepository(profile) || !matchesRepository(profile, q.body) ||
		existing != nil && profile["commit"] != existing["commit"] {
		return nil, ts.ErrUnknown
	}
	return profile, nil
}

func matchesRepository(profile, input object) bool {
	if !sameBinding(profile, input) {
		return false
	}
	expected, _ := input["revision"].(float64)
	if profileRevision(profile) != expected+1 {
		return false
	}
	for k, v := range input {
		if k != "revision" && !reflect.DeepEqual(profile[k], v) {
			return false
		}
	}
	return true
}
