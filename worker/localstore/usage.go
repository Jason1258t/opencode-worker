package localstore

import (
	"errors"
	"io/fs"
	"math"
	"os"
)

// SQLiteBytes measures logical bytes including any SQLite sidecars. Do not
// follow symlinks or silently count a missing database as an empty one.
func SQLiteBytes(path string) (int64, error) {
	var total int64
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		info, err := os.Lstat(path + suffix)
		if suffix != "" && errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return 0, err
		}
		if !info.Mode().IsRegular() || info.Size() < 0 || info.Size() > math.MaxInt64-total {
			return 0, fs.ErrInvalid
		}
		total += info.Size()
	}
	return total, nil
}
