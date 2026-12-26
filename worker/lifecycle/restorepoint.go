package lifecycle

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"

	worker "forge.local/worker"
)

// A restore point is local to one service operation. The old release slot,
// immutable artifact store and external delivery authorities remain in place.
// Never copy a snapshot over them as part of automatic recovery.
type restorePoint struct {
	Operation     string
	Before, After Manifest
	Paused        bool
	SHA256        map[string]string
}

func (m *maintenance) localProfile() error {
	c := m.c
	if c.Tasks.Driver != "sqlite" || c.History.Driver != "sqlite" || c.Artifacts.Driver != "local" ||
		c.Backend != nil || os.Getenv("FS_PROJECTS_DIR") != "" {
		return errors.New("managed update requires an isolated local SQLite profile")
	}
	return nil
}

func (m *maintenance) sources() (map[string]string, error) {
	if err := m.localProfile(); err != nil {
		return nil, err
	}
	c := m.c
	if !slotName.MatchString(m.j.Before) || !slotName.MatchString(m.j.After) || m.j.Before == m.j.After {
		return nil, errors.New("invalid restore point slots")
	}
	files := map[string]string{
		"state.db":     filepath.Join(c.Worker.DataDir, "state.db"),
		"tasks.db":     c.Tasks.Path,
		"history.db":   c.History.Path,
		"worker.yaml":  m.j.Profile,
		"trust.json":   filepath.Join(m.root, "trust.json"),
		"modules.json": filepath.Join(m.root, "modules.json"),
		"slot.json":    filepath.Join(m.root, m.j.Before, "slot.json"),
		binaryName:     filepath.Join(m.root, m.j.Before, binaryName),
	}
	for i, mod := range c.Modules {
		if mod.Enabled {
			files[fmt.Sprintf("module-%d", i)] = mod.ConfigFile
		}
	}
	// Include the opaque journal as evidence. Its owner supplies the
	// read-only semantic check. Never roll it back with a database.
	journal := filepath.Join(c.Worker.DataDir, "delivery")
	if err := worker.Private(journal, os.ModeDir); err == nil {
		entries, err := os.ReadDir(journal)
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			files["delivery-"+entry.Name()] = filepath.Join(journal, entry.Name())
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return files, nil
}

func (m *maintenance) pointDir() string {
	return filepath.Join(m.root, "restore-"+m.j.After)
}

func digestFile(path string, dst io.Writer) (string, error) {
	f, err := openRegular(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err = io.Copy(io.MultiWriter(dst, h), f); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", h.Sum(nil)), nil
}

// An offline main-file copy is valid only for a quiescent database without
// a pending rollback journal or WAL. Never checkpoint a foreign writer.
func noSidecars(path string) error {
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		if _, err := os.Lstat(path + suffix); !errors.Is(err, os.ErrNotExist) {
			return errors.New("expected closed SQLite file without sidecars")
		}
	}
	return nil
}

func integrity(ctx context.Context, path string) error {
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&immutable=1"}).String())
	if err != nil {
		return err
	}
	defer db.Close()
	var result string
	if err := db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return errors.New("SQLite integrity check failed")
	}
	return nil
}

func (m *maintenance) checkOriginal(ctx context.Context, state idleState) error {
	if err := m.localProfile(); err != nil {
		return err
	}
	for _, path := range []string{filepath.Join(m.c.Worker.DataDir, "state.db"), m.c.Tasks.Path, m.c.History.Path} {
		if err := noSidecars(path); err != nil {
			return err
		}
		if err := integrity(ctx, path); err != nil {
			return err
		}
	}
	return state.deliveries(ctx, m.c)
}

func (m *maintenance) snapshot(ctx context.Context) error {
	files, err := m.sources()
	if err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(m.root, ".restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	p := restorePoint{m.j.ID, m.j.Original, m.j.Candidate, m.j.Paused, map[string]string{}}
	for name, path := range files {
		if err = ctx.Err(); err != nil {
			return err
		}
		if filepath.Ext(name) == ".db" {
			if err = noSidecars(path); err != nil {
				return err
			}
		}
		mode := os.FileMode(0600)
		if name == binaryName {
			mode = 0500
		}
		f, err := os.OpenFile(filepath.Join(tmp, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			return err
		}
		p.SHA256[name], err = digestFile(path, f)
		if err == nil {
			err = f.Sync()
		}
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
	}
	if err = writeJSON(filepath.Join(tmp, "point.json"), p); err != nil {
		return err
	}
	if err = publish(tmp, m.pointDir()); err != nil {
		return err
	}
	return m.checkPoint(ctx)
}

// Compare *all* bytes before selecting either version. This v1 updater
// supports no writes or migrations between stop and commit. Unexplained
// differences require offline reconciliation, including on another recover.
func (m *maintenance) checkPoint(ctx context.Context) error {
	files, err := m.sources()
	if err != nil {
		return err
	}
	dir := m.pointDir()
	if err = worker.Private(dir, os.ModeDir); err != nil {
		return err
	}
	var p restorePoint
	if err = readJSON(filepath.Join(dir, "point.json"), &p); err != nil {
		return err
	}
	if p.Operation != m.j.ID || p.Before != m.j.Original || p.After != m.j.Candidate ||
		p.Paused != m.j.Paused || p.SHA256[binaryName] != m.j.Original.SHA256 || len(p.SHA256) != len(files) {
		return errors.New("incompatible restore point")
	}
	for name, path := range files {
		if err := ctx.Err(); err != nil {
			return err
		}
		copyPath := filepath.Join(dir, name)
		for _, file := range []string{copyPath, path} {
			if filepath.Ext(name) == ".db" {
				if err = noSidecars(file); err != nil {
					return err
				}
			}
			sum, err := digestFile(file, io.Discard)
			if err != nil {
				return err
			}
			if sum != p.SHA256[name] {
				return fmt.Errorf("restore point mismatch for %s: reconcile offline", name)
			}
		}
		if filepath.Ext(name) == ".db" {
			if err = integrity(ctx, copyPath); err != nil {
				return err
			}
		}
	}
	state, err := idle(ctx, m.c)
	if err != nil {
		return err
	}
	if !state.paused {
		return errors.New("maintenance pause lost")
	}
	return state.deliveries(ctx, m.c)
}
