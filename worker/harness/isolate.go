package harness

import (
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type paths struct{ work, home, exe, port string }

func isolationPaths(cmd *exec.Cmd, base, home string) (paths, error) {
	if cmd.Err != nil {
		return paths{}, cmd.Err
	}
	u, err := url.Parse(base)
	if err != nil || u.Hostname() != "127.0.0.1" || u.Port() == "" {
		return paths{}, errors.New("sandbox requires a local IPv4 relay")
	}
	resolved := make([]string, 3)
	for i, p := range []string{cmd.Dir, home, cmd.Path} {
		abs, err := filepath.Abs(p)
		if err != nil {
			return paths{}, err
		}
		resolved[i], err = filepath.EvalSymlinks(abs)
		if err != nil {
			return paths{}, err
		}
	}
	work, profile, exe := resolved[0], resolved[1], resolved[2]
	own, err := os.UserHomeDir()
	if err != nil {
		return paths{}, errors.New("sandbox requires a known home")
	}
	own, err = filepath.EvalSymlinks(own)
	if err != nil {
		return paths{}, errors.New("sandbox requires an existing home")
	}
	sensitive := filepath.Join(own, ".config")
	if work == "/" || work == own || strings.HasPrefix(own, work+"/") || work == sensitive || strings.HasPrefix(work, sensitive+"/") ||
		work == profile || strings.HasPrefix(profile, work+"/") || strings.HasPrefix(work, profile+"/") || strings.HasPrefix(exe, work+"/") {
		return paths{}, errors.New("sandbox needs a dedicated workspace and an external executable")
	}
	return paths{work, profile, exe, u.Port()}, nil
}
