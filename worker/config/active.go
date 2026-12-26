package config

import (
	"encoding/json"
	"os"

	"forge.local/worker/projectprofile"
	"forge.local/worker/strictjson"
)

// ActiveProfile is the legacy v1 edit envelope. ReadActive also presents
// the selected v2 documents through the same API.
type ActiveProfile struct {
	Contractor   json.RawMessage `json:"contractor"`
	Registration json.RawMessage `json:"registration"`
}

func ReadActive(dir string) (ActiveProfile, error) {
	snapshot, err := projectprofile.Open(dir)
	if err != nil {
		return ActiveProfile{}, err
	}
	return ActiveAt(snapshot)
}

func ActiveAt(snapshot projectprofile.Snapshot) (ActiveProfile, error) {
	var p ActiveProfile
	if !snapshot.Legacy() {
		var err error
		p.Contractor, err = snapshot.Read("contractor.json")
		if err == nil {
			p.Registration, err = snapshot.Read("receipt.json")
		}
		return p, err
	}
	raw, err := snapshot.Read("active.json")
	if err != nil {
		return p, err
	}
	if strictjson.Decode(raw, &p) != nil || len(p.Contractor) == 0 || len(p.Registration) == 0 {
		return p, errProject
	}
	return p, nil
}
func activeContractor(snapshot projectprofile.Snapshot) ([]byte, error) {
	p, e := ActiveAt(snapshot)
	if os.IsNotExist(e) && snapshot.Legacy() {
		return snapshot.Read("contractor.json")
	}
	return p.Contractor, e
}
