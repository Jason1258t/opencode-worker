// Package operations projects explicit local administrative state for a
// single project. No command, private notes or credentials cross this boundary.
package operations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"forge.local/gateway"
	"forge.local/worker/config"
	"forge.local/worker/lifecycle"
	"forge.local/worker/office"
)

type Source struct {
	ledger           office.OrderReader
	close            func() error
	project, profile string
	routes           *gateway.Library
	policy           office.Policy
}

func read(path string, value any) error {
	info, e := os.Lstat(path)
	if e != nil {
		return e
	}
	if !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return errors.New("invalid operations input")
	}
	data, e := os.ReadFile(path)
	if e != nil {
		return e
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(value) != nil || dec.Decode(new(any)) != io.EOF {
		return errors.New("invalid operations configuration")
	}
	return nil
}

// Open pins the roster for the lifetime of the service. Restart after policy
// changes, just as for the office daemon. The worker profile can be optional.
func Open(project, dir, roster, profile string, lib *gateway.Library) (*Source, error) {
	var cfg office.Config
	if e := read(roster, &cfg); e != nil {
		return nil, e
	}
	if _, ok := cfg.Projects[project]; !ok || dir == "" {
		return nil, office.ErrDenied
	}
	ledger, e := office.Open(dir, cfg)
	if e != nil {
		return nil, e
	}
	return &Source{ledger: ledger, close: ledger.Close, project: project, profile: profile, routes: lib, policy: cfg.Policies[project]}, nil
}
func (s *Source) Close() error { return s.close() }

type item = map[string]any

func modules(path string) ([]item, error) {
	out := []item{}
	if path == "" {
		return out, nil
	}
	cfg, err := config.Load(path)
	if err != nil {
		return nil, err
	}
	for _, m := range cfg.Registry() {
		state := "enabled"
		if m.Health == "unavailable" {
			state = "disabled"
		}
		out = append(out, item{"id": m.ID, "version": m.Version, "state": state})
	}
	// Registration is an inventory entry, not proof of running code.
	var external []lifecycle.Module
	err = read(filepath.Join(cfg.Worker.DataDir, "lifecycle", "modules.json"), &external)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, m := range external {
		out = append(out, item{"id": m.ID, "version": m.Version, "state": "registered"})
	}
	return out, nil
}

func (s *Source) Snapshot(ctx context.Context) (any, error) {
	rows, err := s.ledger.Dashboard(ctx, s.project)
	if err != nil {
		return nil, err
	}
	orders := make([]item, 0, len(rows))
	for _, o := range rows {
		if o.Project != s.project {
			return nil, office.ErrDenied
		}
		orders = append(orders, item{"id": o.ID, "kind": o.Kind, "target": o.Target, "state": o.State, "deadline": o.Deadline.UTC()})
	}
	mods, err := modules(s.profile)
	if err != nil {
		return nil, err
	}
	routes := []item{}
	if s.routes != nil {
		list, err := s.routes.Routes(ctx)
		if err != nil {
			return nil, err
		}
		for _, r := range list {
			routes = append(routes, item{"id": r.ID, "harness": r.Harness, "connections": r.Connections, "fallbackOnLimit": r.FallbackOnLimit})
		}
	}
	policy := func(k string, targets []string) item {
		return item{"kind": k, "targets": append([]string{}, targets...)}
	}
	policies := []item{policy("capabilities", s.policy.Capabilities), policy("destinations", s.policy.Destinations), policy("caches", s.policy.Caches)}
	return item{"projectId": s.project, "generatedAt": time.Now().UTC(), "orders": orders, "modules": mods, "routes": routes, "policies": policies}, nil
}
