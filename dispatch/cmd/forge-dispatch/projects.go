package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"syscall"
	"time"

	"forge.local/dispatch"
	"forge.local/worker"
	"forge.local/worker/delivery"
	"forge.local/worker/office"
	"forge.local/worker/strictjson"
)

var projectID = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,40}$`)

type project struct {
	dir     string
	policy  dispatch.Policy
	roster  office.Config
	profile delivery.Profile
}

// The operator owns the tree and publishes READY last. Never follow a link
// from the registry to another project, a profile or an office.
func trusted(path string, kind os.FileMode) (os.FileInfo, bool) {
	info, err := os.Lstat(path)
	return info, err == nil && info.Mode().Type() == kind &&
		info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0022 == 0
}

func ready(dir string) bool {
	path := filepath.Join(dir, "READY")
	if info, ok := trusted(path, 0); !ok || info.Size() != 3 {
		return false
	}
	b, err := os.ReadFile(path)
	return err == nil && string(b) == "v1\n"
}

func loadProject(dir, id string) (project, bool) {
	p := project{dir: dir}
	if _, ok := trusted(dir, os.ModeDir); !ok || !ready(dir) {
		return project{}, false
	}
	for name, dst := range map[string]any{
		"dispatch.json": &p.policy, "roster.json": &p.roster, "delivery.json": &p.profile,
	} {
		path := filepath.Join(dir, name)
		if _, ok := trusted(path, 0); !ok || strictjson.Read(path, dst) != nil {
			return project{}, false
		}
	}
	repo := filepath.Join(dir, "work.git")
	if p.policy.Project != id || p.profile.ProjectID != id ||
		len(p.roster.Projects) != 1 || p.roster.Projects[id] == nil ||
		len(p.roster.Policies) != 1 || len(p.roster.Policies[id].Destinations) == 0 ||
		p.profile.Chain == nil || len(p.profile.Steps) != 1 && !p.profile.RemoteChain() || p.profile.Steps[0].Target != repo {
		return project{}, false
	}
	if _, ok := trusted(repo, os.ModeDir); !ok {
		return project{}, false
	}
	state := filepath.Join(dir, "office")
	if err := worker.Private(state, os.ModeDir); err != nil && !os.IsNotExist(err) {
		return project{}, false
	}
	for _, name := range []string{"office.db", "office.db-wal", "office.db-shm", "office.db-journal"} {
		if err := worker.Private(filepath.Join(state, name), 0); err != nil && !os.IsNotExist(err) {
			return project{}, false
		}
	}
	return p, ready(dir)
}

func scan(root, primary string) (map[string]project, error) {
	if !filepath.IsAbs(root) || filepath.Clean(root) != root {
		return nil, office.ErrInvalid
	}
	if resolved, err := filepath.EvalSymlinks(root); err != nil || resolved != root {
		return nil, office.ErrDenied
	}
	if info, ok := trusted(root, os.ModeDir); !ok || info.Mode().Perm() != 0700 {
		return nil, office.ErrDenied
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	found := make(map[string]project)
	for _, entry := range entries {
		id := entry.Name()
		if id == primary || !entry.IsDir() || !projectID.MatchString(id) {
			continue
		}
		if p, ok := loadProject(filepath.Join(root, id), id); ok {
			found[id] = p
		}
	}
	return found, nil
}

func (h host) serveProject(ctx context.Context, p project) error {
	s, err := office.Open(filepath.Join(p.dir, "office"), p.roster)
	if err != nil {
		return err
	}
	defer s.Close()
	d, err := dispatch.New(p.policy, p.roster, p.profile, h.journal, h.source, s)
	if err != nil {
		return err
	}
	return h.serve(ctx, p.policy.Project, d)
}

type running struct {
	spec project
	stop context.CancelFunc
	done chan struct{}
}

// One owner per ID. Wait for the old consumer and SQLite store to close
// before replacing them. Keep failed entries until a configuration change
// or restart so scanning cannot reset the broker retry budget.
func (h host) watch(ctx context.Context, root, primary string, interval time.Duration) {
	active := make(map[string]running)
	defer func() {
		for _, r := range active {
			r.stop()
		}
		for _, r := range active {
			<-r.done
		}
	}()
	tick := time.NewTicker(interval)
	defer tick.Stop()
	unavailable := false
	for ctx.Err() == nil {
		found, err := scan(root, primary)
		if err != nil && !unavailable {
			fmt.Fprintln(os.Stderr, "forge-dispatch: FS_PROJECTS_DIR unavailable or untrusted")
		}
		unavailable = err != nil
		for id, r := range active {
			if p, ok := found[id]; ok && reflect.DeepEqual(r.spec, p) {
				continue
			}
			r.stop()
			<-r.done
			delete(active, id)
		}
		for id, p := range found {
			if _, ok := active[id]; ok || ctx.Err() != nil {
				continue
			}
			child, cancel := context.WithCancel(ctx)
			done := make(chan struct{})
			active[id] = running{p, cancel, done}
			go func() {
				defer close(done)
				if err := h.serveProject(child, p); err != nil && child.Err() == nil {
					fmt.Fprintln(os.Stderr, "forge-dispatch:", id, "check project configuration, office and broker")
				}
			}()
		}
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
	}
}
