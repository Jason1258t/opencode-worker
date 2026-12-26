package lifecycle

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	worker "forge.local/worker"
)

type trust struct {
	WorkerID string            `json:"workerId"`
	Key      ed25519.PublicKey `json:"key"`
}

type slot struct {
	Release  Release `json:"release"`
	Previous string  `json:"previous"`
}

var slotName = regexp.MustCompile(`^release-[0-9]+$`)

func readSlot(root, name string, key ed25519.PublicKey) (slot, error) {
	var s slot
	if !slotName.MatchString(name) {
		return s, errors.New("invalid release pointer")
	}
	dir := filepath.Join(root, name)
	if err := worker.Private(dir, os.ModeDir); err != nil {
		return s, err
	}
	if err := readJSON(filepath.Join(dir, "slot.json"), &s); err != nil {
		return s, err
	}
	return s, s.Release.verify(key)
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

// A rename is the sole commit point. Failure to sync afterwards must not
// cause removal of the now-referenced release or an automatic retry.
var ErrUncertain = errors.New("rename succeeded but durability unknown, reconcile with status")

func publish(tmp, dest string) error {
	if err := os.Rename(tmp, dest); err != nil {
		return err
	}
	if err := syncDir(filepath.Dir(dest)); err != nil {
		return fmt.Errorf("%w: %w", ErrUncertain, err)
	}
	return nil
}

func writeJSON(dest string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if len(data) > maxMetadata {
		return errors.New("metadata too large")
	}
	f, err := os.CreateTemp(filepath.Dir(dest), ".metadata-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return publish(f.Name(), dest)
}

func stage(dir, source string, s slot) error {
	f, err := os.OpenFile(filepath.Join(dir, binaryName), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0500)
	if err != nil {
		return err
	}
	if err = s.Release.Manifest.copyVerified(source, f); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return writeJSON(filepath.Join(dir, "slot.json"), s)
}

func switchTo(root, name string) error {
	// Use a private temporary directory to avoid overwriting a stale link.
	temp, err := os.MkdirTemp(root, ".switch-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	link := filepath.Join(temp, "current")
	if err = os.Symlink(name, link); err != nil {
		return err
	}
	return publish(link, filepath.Join(root, "current"))
}

func verifyInstalled(root, name string, s slot) error {
	dir := filepath.Join(root, name)
	if err := worker.Private(filepath.Join(dir, binaryName), 0); err != nil {
		return err
	}
	info, err := os.Lstat(filepath.Join(dir, binaryName))
	if err != nil {
		return err
	}
	if info.Mode().Perm()&0100 == 0 {
		return errors.New("installed Worker is not executable")
	}
	return s.Release.Manifest.copyVerified(dir, io.Discard)
}
