package gitremote

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

func issuanceBudget(ctx context.Context) error {
	deadline, limited := ctx.Deadline()
	if err := ctx.Err(); err != nil {
		return err
	}
	if limited && time.Until(deadline) < tokenRequestTimeout {
		return context.DeadlineExceeded
	}
	return nil
}

// All clients of one installation/repository share an operator-owned
// directory on a persistent local filesystem. Neither an HTTP timeout nor
// restarting the dispatcher can establish that a token was never issued.
func (a App) withIssuance(ctx context.Context, action string, issue func(context.Context) (string, error)) (string, error) {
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
	if budgetErr := issuanceBudget(ctx); budgetErr != nil {
		// A previous operation may already have crossed the transport boundary.
		// Do not create a new marker just to discover whether one exists.
		if _, err := root.Lstat(name); !errors.Is(err, os.ErrNotExist) {
			return "", ErrAppTokenUnknown
		}
		return "", budgetErr
	}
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
	// Sync can consume the remaining parent budget. Start the POST timer
	// only now, and check the parent again immediately before dispatch.
	post, cancel := context.WithTimeout(ctx, tokenRequestTimeout)
	defer cancel()
	var token string
	err = issuanceBudget(ctx)
	if err == nil {
		err = post.Err()
	}
	if err == nil {
		token, err = issue(post)
		// From this point cancellation does not prove non-delivery.
		if err != nil && !errors.Is(err, errAppDenied) {
			return "", ErrAppTokenUnknown
		}
	}
	// A local refusal before dispatch can clear only our own marker,
	// just like a validated response or a definite rejection.
	// Keep the marker descriptor open until the name has been reconciled.
	current, statErr := root.Lstat(name)
	if statErr != nil || !os.SameFile(original, current) || root.Remove(name) != nil || dir.Sync() != nil {
		return "", ErrAppTokenUnknown
	}
	return token, err
}
