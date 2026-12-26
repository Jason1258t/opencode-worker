package config

import (
	"encoding/json"
	"forge.local/worker/strictjson"
	"os"
	"path/filepath"
)

// ActiveProfile is replaced by a single rename. Registration contains the
// operator-visible settings of exactly the contractor the Worker will use.
type ActiveProfile struct {
	Contractor   json.RawMessage `json:"contractor"`
	Registration json.RawMessage `json:"registration"`
}

func ReadActive(dir string) (ActiveProfile, error) {
	var p ActiveProfile
	if _, err := os.Lstat(filepath.Join(dir, "active.json")); err != nil {
		return p, err
	}
	raw, _, err := projectFile(filepath.Join(dir, "active.json"))
	if err != nil {
		return p, err
	}
	if strictjson.Decode(raw, &p) != nil || len(p.Contractor) == 0 || len(p.Registration) == 0 {
		return p, errProject
	}
	return p, nil
}
func activeContractor(dir string) ([]byte, error) {
	p, e := ReadActive(dir)
	if os.IsNotExist(e) {
		raw, _, e := projectFile(filepath.Join(dir, "contractor.json"))
		return raw, e
	}
	return p.Contractor, e
}
