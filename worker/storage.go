package worker

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"forge.local/worker/config"
	"forge.local/worker/localstore"
)

// Only paths opened by Worker itself belong here. The owner of a remote
// service or an injected port controls the budget for that store.
type storageFiles struct {
	tasks, history, artifacts, delivery string
}

func (files storageFiles) reason(policy config.Admission, dataDir string) string {
	for _, db := range []struct {
		name, path string
		limit      int
	}{
		{"checkpoint", filepath.Join(dataDir, "state.db"), policy.MaxStateMiB},
		{"history", files.history, policy.MaxHistoryMiB},
		{"tasks", files.tasks, 0},
	} {
		if db.path == "" {
			continue
		}
		// Separate file mounts may have different free space than the
		// directory containing the journal. Measure both.
		for _, path := range []string{db.path, filepath.Dir(db.path)} {
			if why := volumeReason(db.name, path, policy.MinFreeMiB); why != "" {
				return why
			}
		}
		if db.limit > 0 {
			size, err := localstore.SQLiteBytes(db.path)
			if err != nil {
				return db.name + " storage unavailable"
			}
			if size >= int64(db.limit)<<20 {
				return db.name + " storage budget reached"
			}
		}
	}

	if why := directoryReason("delivery", files.delivery, policy.MinFreeMiB); why != "" {
		return why
	}
	return directoryReason("artifacts", files.artifacts, policy.MinFreeMiB)
}

// The local blob store creates its directory lazily on the first put.
func directoryReason(name, path string, minFreeMiB int) string {
	for ; path != ""; path = filepath.Dir(path) {
		info, err := os.Lstat(path)
		if errors.Is(err, fs.ErrNotExist) && path != filepath.Dir(path) {
			continue
		}
		if err != nil || !info.IsDir() {
			return name + " storage unavailable"
		}
		return volumeReason(name, path, minFreeMiB)
	}
	return ""
}
