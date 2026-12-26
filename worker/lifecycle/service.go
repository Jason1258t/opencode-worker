package lifecycle

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"

	worker "forge.local/worker"
	"forge.local/worker/config"
)

// Request.Argument is a local bundle directory for init/check/apply, the
// expected current version for rollback, a descriptor for add or an ID for remove.
type Request struct {
	Config   string
	Action   string
	Argument string
	TrustKey ed25519.PublicKey // init only
}

type Status struct {
	WorkerID   string    `json:"workerId"`
	Paused     bool      `json:"paused"`
	Current    Manifest  `json:"current"`
	Executable string    `json:"executable"`
	Previous   string    `json:"previousSlot,omitempty"`
	Candidate  *Manifest `json:"candidate,omitempty"`
	Modules    []Module  `json:"modules"`
}

// Run performs offline maintenance. The Worker lock fences admission for
// the entire operation, including the final selector rename.
func Run(ctx context.Context, q Request) (Status, error) {
	var result Status
	if q.Config == "" || (q.Action != "init" && q.TrustKey != nil) {
		return result, errors.New("explicit config required, trust key only allowed on init")
	}
	path, err := filepath.Abs(q.Config)
	if err != nil {
		return result, err
	}
	c, err := config.Load(path)
	if err != nil {
		return result, err
	}
	guard, err := maintenanceLock(c)
	if err != nil {
		return result, err
	}
	defer guard.Close()
	if q.Action != "init" {
		if err := noPending(filepath.Join(c.Worker.DataDir, "lifecycle")); err != nil {
			return result, err
		}
	}
	lock, err := lockProfile(c)
	if err != nil {
		return result, err
	}
	defer lock.Close()
	result.WorkerID = c.Worker.ID
	snapshot, err := idle(ctx, c)
	if err != nil {
		return result, err
	}
	result.Paused = snapshot.paused

	root := filepath.Join(c.Worker.DataDir, "lifecycle")
	var pin trust
	result.Executable = filepath.Join(root, "current", binaryName)
	var current string
	var active slot
	if q.Action == "init" {
		if _, err = os.Lstat(root); !errors.Is(err, os.ErrNotExist) {
			return result, errors.New("lifecycle already initialized or inaccessible")
		}
		pin = trust{result.WorkerID, q.TrustKey}
		result.Modules = []Module{}
	} else {
		if err := worker.Private(root, os.ModeDir); err != nil {
			return result, err
		}
		if err := readJSON(filepath.Join(root, "trust.json"), &pin); err != nil {
			return result, err
		}
		if pin.WorkerID != result.WorkerID {
			return result, errors.New("trust record belongs to a different Worker")
		}
		current, err = os.Readlink(filepath.Join(root, "current"))
		if err != nil {
			return result, err
		}
		active, err = readSlot(root, current, pin.Key)
		if err != nil {
			return result, err
		}
		result.Current = active.Release.Manifest
		result.Previous = active.Previous
		if err := readJSON(filepath.Join(root, "modules.json"), &result.Modules); err != nil {
			return result, err
		}
		if err := validateModules(result.Modules, result.Current); err != nil {
			return result, err
		}
		// A damaged binary must not prevent recovery via a verified prior slot.
		if q.Action != "rollback" && q.Action != "remove" {
			if err := verifyInstalled(root, current, active); err != nil {
				return result, err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	switch q.Action {
	case "status", "list":
	case "add", "remove":
		err = result.editModules(root, q)
	case "rollback":
		err = result.rollback(ctx, path, root, active, pin, q.Argument)
	case "init", "check", "apply":
		err = result.update(ctx, path, root, current, pin, q)
	default:
		err = errors.New("unknown lifecycle action")
	}
	return result, err
}

func (result *Status) rollback(ctx context.Context, path, root string, active slot, pin trust, expected string) error {
	if expected != result.Current.Version || active.Previous == "" {
		return errors.New("wrong current version or no previous release")
	}
	target, err := readSlot(root, active.Previous, pin.Key)
	if err != nil {
		return err
	}
	if !newer(result.Current.Version, target.Release.Manifest.Version) {
		return errors.New("rollback must select an older version")
	}
	if err := validateModules(result.Modules, target.Release.Manifest); err != nil {
		return err
	}
	if err := confirm(ctx, path, root, active.Previous, target, pin.Key); err != nil {
		return err
	}
	if err := switchTo(root, active.Previous); err != nil {
		return err
	}
	result.Current = target.Release.Manifest
	result.Previous = target.Previous
	return nil
}

func newer(a, b string) bool {
	left, e1 := version(a)
	right, e2 := version(b)
	return e1 == nil && e2 == nil && slices.Compare(left, right) > 0
}

func (result *Status) update(ctx context.Context, path, root, current string, pin trust, q Request) error {
	if q.Argument == "" {
		return errors.New("missing bundle")
	}
	next := slot{Previous: current}
	if err := readJSON(filepath.Join(q.Argument, "release.json"), &next.Release); err != nil {
		return err
	}
	if err := next.Release.verify(pin.Key); err != nil {
		return err
	}
	candidate := next.Release.Manifest
	if current != "" && !newer(candidate.Version, result.Current.Version) {
		return errors.New("expected a newer Worker release")
	}
	if err := validateModules(result.Modules, candidate); err != nil {
		return err
	}
	if q.Action == "check" {
		result.Candidate = &candidate
		return candidate.copyVerified(q.Argument, io.Discard)
	}
	if err := install(ctx, path, root, q.Argument, next, pin); err != nil {
		return err
	}
	result.Current = candidate
	result.Previous = current
	return nil
}

func install(ctx context.Context, profile, root, source string, next slot, pin trust) error {
	final := root
	if next.Previous == "" {
		tmp, err := os.MkdirTemp(filepath.Dir(root), ".lifecycle-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmp)
		root = tmp
		if err := writeJSON(filepath.Join(root, "trust.json"), pin); err != nil {
			return err
		}
		if err := writeJSON(filepath.Join(root, "modules.json"), []Module{}); err != nil {
			return err
		}
	}
	name, err := prepare(ctx, profile, root, source, next, pin)
	if err != nil {
		return err
	}
	err = switchTo(root, name)
	if err != nil && !errors.Is(err, ErrUncertain) {
		os.RemoveAll(filepath.Join(root, name))
	}
	if err == nil && root != final {
		return publish(root, final)
	}
	return err
}

// confirm runs only a verified local Worker, without daemon startup. Rehash
// after the probe to detect damage before publishing the slot.
func confirm(ctx context.Context, profile, root, name string, s slot, key ed25519.PublicKey) error {
	if err := verifyInstalled(root, name, s); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(root, name, binaryName), "--config", profile, "--json", "config", "validate")
	cmd.Env = []string{"LANG=C"}
	cmd.Dir = filepath.Join(root, name)
	cmd.WaitDelay = time.Second
	var output limitedOutput
	cmd.Stdout = &output
	var r struct {
		Version int
		OK      bool
		Data    struct {
			Config string
			Valid  bool
		}
	}
	if err := cmd.Run(); err != nil || json.Unmarshal(output.buf.Bytes(), &r) != nil || r.Version != 1 || !r.OK || !r.Data.Valid || r.Data.Config != profile {
		return fmt.Errorf("Worker %s failed config validation", s.Release.Manifest.Version)
	}
	if err := verifyInstalled(root, name, s); err != nil {
		return err
	}
	stored, err := readSlot(root, name, key)
	if err != nil {
		return err
	}
	if stored.Release.Manifest != s.Release.Manifest || stored.Previous != s.Previous {
		return errors.New("release metadata changed during probe")
	}
	return ctx.Err()
}

type limitedOutput struct{ buf bytes.Buffer }

func (o *limitedOutput) Write(p []byte) (int, error) {
	if o.buf.Len()+len(p) > 65536 {
		return 0, errors.New("probe output too large")
	}
	return o.buf.Write(p)
}

func prepare(ctx context.Context, profile, root, source string, next slot, pin trust) (string, error) {
	dir, err := os.MkdirTemp(root, "release-")
	if err != nil {
		return "", err
	}
	keep := false
	defer func() {
		if !keep {
			os.RemoveAll(dir)
		}
	}()
	if err := stage(dir, source, next); err != nil {
		return "", err
	}
	name := filepath.Base(dir)
	if err := syncDir(root); err != nil {
		return "", err
	}
	if err := confirm(ctx, profile, root, name, next, pin.Key); err != nil {
		return "", err
	}
	keep = true
	return name, nil
}
