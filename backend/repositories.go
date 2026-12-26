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
	if repositoryToken.MatchString(field(profile, "repository")) {
		return false
	}
	for _, path := range profile["paths"].([]any) {
		if protectedFile.MatchString(path.(string)) {
			return false
		}
	}
	return true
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
	if q.Operation == "connectRepository" && !visible(q.Route) {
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
	if q.Operation == "listRepositoryProfiles" {
		page["items"] = slices.DeleteFunc(items, func(entry any) bool {
			p := entry.(object)
			a := Access{Operation: q.Operation, Project: field(p, "projectId"), Route: field(p, "route")}
			return !q.allowed(a) || !visible(a.Route)
		})
		return page, nil
	}

	return q.connectRepository(projects[q.Project], environments[field(q.body, "environment")])
}

func (q *request) connectRepository(existing, env object) (any, error) {
	// An existing binding remains readable and replayable when choices change.
	// Only the adapter can atomically fence concurrent creates and key reuse.
	if existing != nil {
		if !matchesRepository(existing, q.body) {
			return nil, ts.ErrState
		}
	} else {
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
	if err != nil || !matchesRepository(profile, q.body) || existing != nil && !reflect.DeepEqual(profile, existing) {
		return nil, ts.ErrUnknown
	}
	return profile, nil
}

func matchesRepository(profile, input object) bool {
	for k, v := range input {
		if !reflect.DeepEqual(profile[k], v) {
			return false
		}
	}
	return true
}
