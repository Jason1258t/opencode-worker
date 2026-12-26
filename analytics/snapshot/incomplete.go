// Package snapshot describes the file boundary between local analytics
// exporters and summary readers. It does not open a database.
package snapshot

import (
	"errors"
	"os"
)

// MarkIncomplete is sticky for this summary path. Successful exports never
// remove another writer's warning or replace a file at the marker path.
func MarkIncomplete(path string) error {
	if path == "" {
		return os.ErrInvalid
	}
	f, err := os.OpenFile(path+".incomplete", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return f.Close()
}

// Incomplete checks presence only. Never read or follow a marker.
func Incomplete(path string) (bool, error) {
	if path == "" {
		return false, os.ErrInvalid
	}
	_, err := os.Lstat(path + ".incomplete")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}
