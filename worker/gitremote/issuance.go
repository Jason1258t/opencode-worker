package gitremote

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// All clients of one installation/repository share an operator-owned
// directory on a persistent local filesystem. Neither an HTTP timeout nor
// restarting the dispatcher can establish that a token was never issued.
func (a App) withIssuance(action string, issue func() (string, error)) (string, error) {
	path := os.Getenv("FS_GITHUB_STATE")
	if !filepath.IsAbs(path) || path != filepath.Clean(path) {
		return "", errApp
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return "", errApp
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) {
		return "", errApp
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return "", errApp
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return "", errApp
	}
	defer dir.Close()
	opened, err := dir.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return "", errApp
	}
	name := fmt.Sprintf("issuance-%d-%d.pending", a.InstallationID, a.RepositoryID)
	marker, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", ErrAppTokenUnknown
		}
		return "", errApp
	}
	defer marker.Close()
	_, writeErr := fmt.Fprintf(marker, "%s %s\n", time.Now().UTC().Format(time.RFC3339Nano), action)
	original, statErr := marker.Stat()
	if errors.Join(writeErr, statErr, marker.Sync(), dir.Sync()) != nil {
		return "", ErrAppTokenUnknown
	}
	token, err := issue()
	if err != nil && !errors.Is(err, errAppDenied) {
		return "", ErrAppTokenUnknown
	}
	// Only a validated response or definite rejection clears the barrier.
	// Keep the marker descriptor open until the name has been reconciled.
	current, statErr := root.Lstat(name)
	if statErr != nil || !os.SameFile(original, current) || root.Remove(name) != nil || dir.Sync() != nil {
		return "", ErrAppTokenUnknown
	}
	return token, err
}
