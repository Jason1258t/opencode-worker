package repositories

import (
	"context"
	"encoding/json"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/gitremote"
	"forge.local/worker/strictjson"
	"os"
	"path/filepath"
)

func checkAccess(in input) (*gitremote.Access, error) {
	if in.AccessID == "" {
		if in.RemoteBranch != "" {
			return nil, ts.ErrInvalidRequest
		}
		return nil, nil
	}
	a, e := gitremote.Lookup(in.AccessID, in.Repository)
	if e != nil || in.RemoteBranch != "" && (!a.CanPublish || !gitremote.ValidTarget(in.Branch, in.RemoteBranch)) {
		return nil, ts.ErrInvalidRequest
	}
	return &a, nil
}
func readRegistration(dir string, rec *registration) error {
	p, e := config.ReadActive(dir)
	if os.IsNotExist(e) {
		e = strictjson.Read(filepath.Join(dir, "receipt.json"), rec)
		if rec.Profile.Revision == 0 {
			rec.Profile.Revision = 1
		}
		return e
	}
	if e != nil {
		return e
	}
	return strictjson.Decode(p.Registration, rec)
}
func (s *Store) edit(ctx context.Context, dir string, in input, rev uint64, token, intent string) (any, error) {
	var current registration
	if !privateDirectory(dir) || !ready(dir) || readRegistration(dir, &current) != nil {
		return nil, ts.ErrState
	}
	old := current.Profile
	if old.ProjectID != in.ProjectID || old.Branch != in.Branch || old.Repository != in.Repository || old.AccessID != in.AccessID || old.RemoteBranch != in.RemoteBranch || !commitID.MatchString(old.Commit) || rev >= 9007199254740991 {
		return nil, ts.ErrState
	}
	if current.Key == token && current.Intent == intent && old.Revision == rev+1 {
		return old, nil
	}
	if old.Revision != rev {
		return nil, ts.ErrState
	}
	if _, e := checkAccess(in); e != nil {
		return nil, e
	}
	root, e := s.tasks.ProjectRoot(ctx, in.ProjectID)
	if e != nil || root != filepath.Join(dir, "repo") {
		return nil, ts.ErrState
	}
	p, e := s.selectPreset(ctx, in)
	if e != nil {
		return nil, e
	}
	next := registration{profile{rev + 1, in, old.Commit, old.Delivery, old.State}, token, intent}
	cfg, e := s.contractor(dir, dir, p, next)
	if e != nil {
		return nil, e
	}
	raw, e := json.Marshal(cfg)
	if e != nil || config.ValidateContractorJSON(raw, dir) != nil {
		return nil, ts.ErrInvalidRequest
	}
	meta, e := json.Marshal(next)
	if e != nil {
		return nil, e
	}
	active, e := json.Marshal(config.ActiveProfile{Registration: meta, Contractor: raw})
	if e != nil || len(active) > strictjson.MaxBytes {
		return nil, ts.ErrInvalidRequest
	}
	if e = put(s.root, ".request-"+token, []byte(intent)); e != nil {
		return nil, e
	}
	e = s.tasks.WhileIdle(ctx, in.ProjectID, func() error {
		if put(dir, "active.json", active) != nil {
			return ts.ErrUnknown
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	return next.Profile, nil
}

// CheckQueue checks server policy before the panel queues billable work.
// Only local files are consulted. The publisher separately verifies the
// remote branch, PR and actual GitHub access at delivery time.
func (s *Store) CheckQueue(project string) error {
	if !id.MatchString(project) {
		return nil
	}
	dir := filepath.Join(s.root, project)
	if _, err := os.Lstat(dir); os.IsNotExist(err) {
		return nil
	}
	var rec registration
	if !privateDirectory(dir) || !ready(dir) || readRegistration(dir, &rec) != nil || rec.Profile.ProjectID != project {
		return ts.ErrUnavailable
	}
	if _, err := checkAccess(rec.Profile.input); err != nil {
		return ts.ErrUnavailable
	}
	return nil
}
