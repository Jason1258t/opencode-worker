package worker

import (
	"io/fs"
	"math"
	"strconv"
	"strings"

	"forge.local/worker/config"
	"golang.org/x/sys/unix"
)

// Git workspaces live directly under dataDir. Use blocks available to the
// worker, excluding the filesystem's reserve. Never log raw sensor errors.
func admissionReason(policy config.Admission, dataDir string, pressure fs.FS) string {
	var stat unix.Statfs_t
	if unix.Statfs(dataDir, &stat) != nil || stat.Bsize <= 0 || stat.Bavail > math.MaxUint64/uint64(stat.Bsize) {
		return "workspace disk space unavailable"
	}
	if stat.Bavail*uint64(stat.Bsize)>>20 < uint64(policy.MinFreeMiB) {
		return "workspace disk space below minimum"
	}
	limits := policy.PSI
	if limits == nil {
		return ""
	}
	for _, sensor := range []struct {
		name  string
		limit int
	}{{"cpu", limits.CPU}, {"memory", limits.Memory}, {"io", limits.IO}} {
		raw, err := fs.ReadFile(pressure, sensor.name)
		avg, ok := pressureAvg10(string(raw))
		if err != nil || !ok {
			return sensor.name + " pressure unavailable"
		}
		if avg >= float64(sensor.limit) {
			return sensor.name + " pressure too high"
		}
	}
	return ""
}

// "full" counts only simultaneous stalls of all non-idle tasks. Never
// substitute that smaller number if the configured "some" sample is absent.
func pressureAvg10(raw string) (float64, bool) {
	var avg float64
	found := false
	for line := range strings.SplitSeq(raw, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != "some" {
			continue
		}
		for _, field := range fields[1:] {
			value, ok := strings.CutPrefix(field, "avg10=")
			if !ok {
				continue
			}
			if found || strings.Trim(value, "0123456789.") != "" {
				return 0, false
			}
			n, err := strconv.ParseFloat(value, 64)
			if err != nil || n > 100 {
				return 0, false
			}
			avg, found = n, true
		}
	}
	return avg, found
}
