package runner

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// Only manage siblings of the explicitly delegated supervisor under this
// service. Never adopt an operator-supplied path or modify a parent slice.
func delegation() (string, error) {
	raw, err := os.ReadFile("/proc/self/cgroup")
	value, ok := strings.CutPrefix(strings.TrimSpace(string(raw)), "0::")
	if err != nil || !ok || !filepath.IsAbs(value) || filepath.Clean(value) != value || strings.Contains(value, "\n") || filepath.Base(value) != "supervisor" {
		return "", errLimits
	}
	parent := filepath.Join("/sys/fs/cgroup", filepath.Dir(value))
	if !strings.HasSuffix(parent, ".service") || os.Geteuid() == 0 {
		return "", errLimits
	}
	var stat unix.Statfs_t
	info, err := os.Lstat(parent)
	if err != nil || !info.IsDir() || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || unix.Statfs(parent, &stat) != nil || stat.Type != unix.CGROUP2_SUPER_MAGIC {
		return "", errLimits
	}
	data, err := os.ReadFile(filepath.Join(parent, "cgroup.controllers"))
	if err != nil {
		return "", errLimits
	}
	for _, control := range []string{"cpu", "memory", "pids"} {
		if !strings.Contains(" "+strings.TrimSpace(string(data))+" ", " "+control+" ") {
			return "", errLimits
		}
	}
	return parent, nil
}

func setControl(path, value string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	_, err = f.WriteString(value + "\n")
	if e := f.Close(); err == nil {
		err = e
	}
	return err
}
func createGroup(l Limits) (*os.File, error) {
	parent, err := delegation()
	if err != nil || setControl(filepath.Join(parent, "cgroup.subtree_control"), "+cpu +memory +pids") != nil {
		return nil, errLimits
	}
	path, err := os.MkdirTemp(parent, "attempt-")
	if err != nil {
		return nil, errLimits
	}
	for file, value := range map[string]string{
		"cpu.max":         fmt.Sprintf("%d 100000", l.CPUPercent*1000),
		"memory.max":      fmt.Sprint(int64(l.MemoryMiB) << 20),
		"memory.swap.max": "0", "memory.oom.group": "1", "pids.max": fmt.Sprint(l.Tasks),
	} {
		if setControl(filepath.Join(path, file), value) != nil {
			os.Remove(path)
			return nil, errLimits
		}
	}
	dir, err := os.Open(path)
	if err != nil {
		os.Remove(path)
		return nil, errLimits
	}
	return dir, nil
}
func groupFailed(dir *os.File) bool {
	for file, event := range map[string]string{"memory.events": "oom", "pids.events": "max", "cgroup.events": "populated"} {
		data, err := os.ReadFile(filepath.Join(dir.Name(), file))
		if err != nil || !strings.Contains("\n"+string(data), "\n"+event+" 0\n") {
			return true
		}
	}
	return false
}
