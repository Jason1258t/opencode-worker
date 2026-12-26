package repositories

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/worker/config"
	"forge.local/worker/gitremote"
	"forge.local/worker/projectprofile"
	"forge.local/worker/projectprofile/install"
	"forge.local/worker/strictjson"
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
	snapshot, err := projectprofile.Open(dir)
	if err != nil || registrationAt(snapshot, rec) != nil || !snapshot.Current() {
		return ts.ErrState
	}
	return nil
}

func registrationAt(snapshot projectprofile.Snapshot, rec *registration) error {
	p, e := config.ActiveAt(snapshot)
	if os.IsNotExist(e) && snapshot.Legacy() {
		e = snapshot.Decode("receipt.json", rec)
		if rec.Profile.Revision == 0 {
			rec.Profile.Revision = 1
		}
		return e
	}
	if e != nil {
		return e
	}
	if err := strictjson.Decode(p.Registration, rec); err != nil {
		return err
	}
	if snapshot.Legacy() {
		// v1 edits were stored separately. Never let a damaged active.json
		// replace the immutable publication destination during migration.
		var original registration
		if snapshot.Decode("receipt.json", &original) != nil || original.Profile.target() != rec.Profile.target() {
			return ts.ErrState
		}
	}
	return nil
}

// Replay consults only the selected ancestry, never an uncommitted stage.
// Reading a superseded receipt must not make it current again.
func (s *Store) replay(ctx context.Context, selected projectprofile.Snapshot, current registration, rev uint64, token, intent, repo string) (any, error) {
	root, e := s.tasks.ProjectRoot(ctx, current.Profile.ProjectID)
	if e != nil || root != repo {
		return nil, ts.ErrState
	}
	target := current.Profile.target()
	cursor := selected
	for current.Profile.Revision > rev {
		if ctx.Err() != nil {
			return nil, ts.ErrUnavailable
		}
		previous, err := cursor.Previous()
		var rec registration
		if err != nil || registrationAt(previous, &rec) != nil || rec.Profile.Revision != current.Profile.Revision-1 || rec.Profile.target() != target {
			return nil, ts.ErrState
		}
		current, cursor = rec, previous
	}
	if current.Profile.Revision != rev || current.Intent != intent || current.Key != token || !selected.Current() {
		return nil, ts.ErrState
	}
	return current.Profile, nil
}

func (s *Store) edit(ctx context.Context, dir string, in input, rev uint64, token, intent string) (any, error) {
	var current registration
	if !privateDirectory(dir) {
		return nil, ts.ErrState
	}
	selected, e := projectprofile.Open(dir)
	if e != nil || registrationAt(selected, &current) != nil {
		return nil, ts.ErrState
	}
	old := current.Profile
	if old.ProjectID != in.ProjectID || old.Branch != in.Branch || old.Repository != in.Repository || old.AccessID != in.AccessID || old.RemoteBranch != in.RemoteBranch || !commitID.MatchString(old.Commit) || rev >= 9007199254740991 {
		return nil, ts.ErrState
	}
	if old.Revision > rev {
		return s.replay(ctx, selected, current, rev+1, token, intent, filepath.Join(dir, "repo"))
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
	if e = projectprofile.RecordIntent(s.root, token, intent); e != nil {
		return nil, e
	}
	update, e := install.Edit(selected, old.target(), meta, raw)
	if e != nil {
		return nil, ts.ErrState
	}
	defer update.Close()
	e = s.tasks.WhileIdle(ctx, in.ProjectID, func() error {
		if err := update.Activate(); err != nil {
			if errors.Is(err, projectprofile.ErrInvalid) {
				return ts.ErrState
			}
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
	if !privateDirectory(dir) || readRegistration(dir, &rec) != nil || rec.Profile.ProjectID != project {
		return ts.ErrUnavailable
	}
	if _, err := checkAccess(rec.Profile.input); err != nil {
		return ts.ErrUnavailable
	}
	return nil
}
