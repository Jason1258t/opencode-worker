package config

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"syscall"

	"forge.local/worker/delivery"
	"forge.local/worker/internal/runner"
	"forge.local/worker/strictjson"
)

var projectName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,40}$`)
var errProject = errors.New("unavailable or invalid project profile")

func trusted(info os.FileInfo) bool {
	return info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0022 == 0
}

func trustedRoot(dir string) bool {
	if !filepath.IsAbs(dir) || dir == "/" || filepath.Clean(dir) != dir {
		return false
	}
	actual, err := filepath.EvalSymlinks(dir)
	if err != nil || actual != dir {
		return false
	}
	info, err := os.Lstat(dir)
	return err == nil && info.IsDir() && trusted(info) && info.Mode().Perm() == 0700
}

func projectFile(path string) ([]byte, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, errProject
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !trusted(info) || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return nil, nil, errProject
	}
	data, err := io.ReadAll(io.LimitReader(f, strictjson.MaxBytes+1))
	return data, info, err
}

// ValidateContractorJSON checks a generated Contractor against the same local
// runtime requirements as the Worker. It does not grant admission to a project.
func ValidateContractorJSON(raw []byte, base string) error {
	_, err := contractorJSON(raw, base, "")
	return err
}

func contractorJSON(raw []byte, base, project string) (*runner.Profile, error) {
	var p runner.Profile
	if strictjson.Decode(raw, &p) != nil || !filepath.IsAbs(p.Repository) ||
		!projectName.MatchString(p.ProjectID) || project != "" && (p.ProjectID != project || p.Repository != filepath.Join(base, "repo")) {
		return nil, errProject
	}
	if err := p.Validate(base); err != nil {
		return nil, err
	}
	return &p, nil
}

// ProjectRoot also supports registration before READY is published.
func ProjectRoot(dir, id string) (string, error) {
	if !projectName.MatchString(id) || !trustedRoot(dir) {
		return "", errProject
	}
	repo := filepath.Join(dir, id, "repo")
	if actual, err := filepath.EvalSymlinks(repo); err != nil || actual != repo {
		return "", errProject
	}
	return repo, nil
}

// Project loads one published pair on demand. A directory name is never a
// source of task authority. The caller supplies the TaskService project ID.
func (c Config) Project(dir, id string) (Execution, error) {
	repo, err := ProjectRoot(dir, id)
	if err != nil {
		return Execution{}, err
	}
	base := filepath.Join(dir, id)
	target := filepath.Join(base, "work.git")
	for _, path := range []string{base, repo, filepath.Join(repo, ".git"), target} {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || !trusted(info) {
			return Execution{}, errProject
		}
	}
	marker := filepath.Join(base, "READY")
	data, before, err := projectFile(marker)
	if err != nil || string(data) != "v1\n" {
		return Execution{}, errProject
	}
	raw, _, err := projectFile(filepath.Join(base, "contractor.json"))
	if err != nil {
		return Execution{}, errProject
	}
	p, err := contractorJSON(raw, base, id)
	if err != nil || p.Repository != repo {
		return Execution{}, errProject
	}
	for _, path := range []string{c.Worker.DataDir, c.Tasks.Path, c.History.Path, c.Artifacts.Directory} {
		if path != "" && inside(repo, path) {
			return Execution{}, errProject
		}
	}
	var plan delivery.Profile
	raw, _, err = projectFile(filepath.Join(base, "delivery.json"))
	if err != nil || strictjson.Decode(raw, &plan) != nil || plan.ProjectID != id ||
		plan.Chain == nil || plan.Chain.BaseCommit != p.Commit || len(plan.Steps) != 1 && !plan.RemoteChain() || plan.Steps[0].Target != target {
		return Execution{}, errProject
	}
	gate, err := delivery.NewGate(filepath.Join(c.Worker.DataDir, "delivery"), plan)
	if err != nil {
		return Execution{}, errProject
	}
	data, after, err := projectFile(marker)
	if err != nil || string(data) != "v1\n" || !os.SameFile(before, after) || before.ModTime() != after.ModTime() {
		return Execution{}, errProject
	}
	return Execution{Contractor: p, Delivery: gate}, nil
}
