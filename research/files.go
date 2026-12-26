package research

import (
	"os"
	"syscall"

	"forge.local/worker/office"
	"forge.local/worker/strictjson"
)

// Files are local operator inputs shared by the one-shot CLI and daemon.
type Files struct {
	Dir, Roster, Plan, Project string
}

type config struct {
	UID *int `json:"uid"`
	Plan
}

func trusted(path string, dst any) bool {
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0022 != 0 {
		return false
	}
	stat, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid() && strictjson.Read(path, dst) == nil
}

// Load rechecks ownership, UID and project on every read.
func (f Files) Load() (Plan, office.Config, error) {
	var cfg config
	var members office.Config
	if f.Dir == "" || f.Project == "" || !trusted(f.Plan, &cfg) || cfg.UID == nil ||
		*cfg.UID != os.Geteuid() || cfg.Project != f.Project || !trusted(f.Roster, &members) {
		return Plan{}, office.Config{}, ErrPlan
	}
	return cfg.Plan, members, nil
}
