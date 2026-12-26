package lifecycle

import (
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
)

// Module records the operator's declaration. No code or permission is loaded.
type Module struct {
	ID                 string   `json:"id"`
	Version            string   `json:"version"`
	API                int      `json:"api"`
	MinWorker          string   `json:"minWorker"`
	MaxWorkerExclusive string   `json:"maxWorkerExclusive"`
	Capabilities       []string `json:"capabilities"`
	Permissions        []string `json:"permissions"`
	Restrictions       []string `json:"restrictions"`
}

var identifier = regexp.MustCompile(`^[a-z][a-z0-9._-]{0,63}$`)

func validateModules(modules []Module, target Manifest) error {
	if modules == nil || len(modules) > 128 {
		return errors.New("expected up to 128 modules")
	}
	ids := map[string]bool{"tasks": true, "history": true, "artifacts": true, "demo": true}
	for _, m := range modules {
		if !identifier.MatchString(m.ID) || ids[m.ID] {
			return errors.New("invalid, duplicate or reserved module id")
		}
		ids[m.ID] = true
		if _, err := version(m.Version); err != nil {
			return fmt.Errorf("module %s: %w", m.ID, err)
		}
		lo, err1 := version(m.MinWorker)
		hi, err2 := version(m.MaxWorkerExclusive)
		v, err3 := version(target.Version)
		if err1 != nil || err2 != nil || err3 != nil || m.API != target.API || slices.Compare(v, lo) < 0 || slices.Compare(v, hi) >= 0 {
			return fmt.Errorf("module %s incompatible with Worker %s", m.ID, target.Version)
		}
		if len(m.Capabilities) == 0 || len(m.Restrictions) == 0 {
			return fmt.Errorf("module %s needs capabilities and restrictions", m.ID)
		}
		for _, list := range [][]string{m.Capabilities, m.Permissions, m.Restrictions} {
			if list == nil || len(list) > 32 {
				return errors.New("expected up to 32 entries per module field")
			}
			seen := map[string]bool{}
			for _, item := range list {
				if !identifier.MatchString(item) || seen[item] {
					return errors.New("invalid or duplicate module declaration")
				}
				seen[item] = true
			}
		}
	}
	return nil
}

func (result *Status) editModules(root string, q Request) error {
	current := result.Current
	modules := slices.Clone(result.Modules)

	if q.Action == "add" {
		var m Module
		if err := readJSON(q.Argument, &m); err != nil {
			return err
		}
		modules = append(modules, m)
	} else {
		index := slices.IndexFunc(modules, func(m Module) bool { return m.ID == q.Argument })
		if index < 0 {
			return errors.New("module not found")
		}
		modules = slices.Delete(modules, index, index+1)
	}
	if err := validateModules(modules, current); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(root, "modules.json"), modules); err != nil {
		return err
	}
	result.Modules = modules
	return nil
}
