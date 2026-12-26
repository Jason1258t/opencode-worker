package delivery

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"syscall"
)

func equal(a, b any) bool {
	left, e1 := json.Marshal(a)
	right, e2 := json.Marshal(b)
	return e1 == nil && e2 == nil && bytes.Equal(left, right)
}

// Each trusted local project owns one journal. Keep the lock across destination
// inspection and mutation, including concurrent invocations from separate CLIs.
func (s Service) withRecord(project, acceptance string, fn func(*Record, func() error) error) (Record, error) {
	var empty Record
	if !id.MatchString(project) || !id.MatchString(acceptance) || s.StateDir == "" {
		return empty, ErrDenied
	}
	if err := os.MkdirAll(s.StateDir, 0700); err != nil {
		return empty, err
	}
	name := filepath.Join(s.StateDir, sum([]byte(project)))
	lock, err := os.OpenFile(name+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return empty, err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return empty, err
	}
	records := map[string]Record{}
	b, err := os.ReadFile(name + ".json")
	if err == nil {
		if err = json.Unmarshal(b, &records); err != nil {
			return empty, err
		}
		if records == nil {
			return empty, ErrConflict
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return empty, err
	}
	current, exists := records[acceptance]
	if exists && (current.Decision.Order.ID != acceptance || current.Decision.Order.ProjectID != project) {
		return empty, ErrConflict
	}
	committed := current
	committed.Receipts = slices.Clone(current.Receipts)
	save := func() error {
		for key, other := range records {
			// A second order ID cannot bypass an unresolved write to the same target.
			if key != acceptance && current.Delivery != nil {
				for i, rec := range other.Receipts {
					if rec.Status == "unknown" && (i >= len(other.Steps) || slices.Contains(current.Steps, other.Steps[i])) {
						return ErrUnknown
					}
				}
			}
			if other.Delivery != nil && (other.Delivery.ID == acceptance || key != acceptance && current.Delivery != nil && other.Delivery.ID == current.Delivery.ID) {
				return ErrConflict
			}
		}
		if current.Delivery != nil {
			if _, taken := records[current.Delivery.ID]; taken {
				return ErrConflict
			}
		}
		records[acceptance] = current
		data, err := json.Marshal(records)
		if err != nil {
			return err
		}
		if err = replaceFile(name+".json", data); err != nil {
			return err
		}
		committed = current
		committed.Receipts = slices.Clone(current.Receipts)
		return nil
	}
	err = fn(&current, save)
	return committed, err
}

func staged(dir string, data []byte) (string, error) {
	f, err := os.CreateTemp(dir, ".forge-*")
	if err != nil {
		return "", err
	}
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

func syncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func replaceFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := staged(dir, data)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	if err = os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDir(dir)
}
