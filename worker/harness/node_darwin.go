package harness

import (
	"debug/macho"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Only recognize the dedicated installation's exact launcher. Never follow
// arbitrary shell commands or derive read grants from project manifests.
const dshLauncher = `#!/bin/sh
set -eu
exec /opt/homebrew/bin/node "$(dirname "$0")/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"
`

func nodeProfile(cmd *exec.Cmd, exe, work string, policy *string, args *[]string) (string, error) {
	info, err := os.Stat(exe)
	if err != nil {
		return "", err
	}
	if info.Size() != int64(len(dshLauncher)) || !info.Mode().IsRegular() {
		return exe, nil
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		return "", err
	}
	if string(data) != dshLauncher {
		return exe, nil
	}
	root := filepath.Dir(exe)
	mods := filepath.Join(root, "node_modules")
	entry := filepath.Join(mods, "@deepseek-ai/dsh/lib/bin.js")
	resolved, err := filepath.EvalSymlinks(entry)
	if err != nil || resolved != entry || strings.HasPrefix(work+"/", mods+"/") || strings.HasPrefix(mods+"/", work+"/") {
		return "", errors.New("dsh requires a dedicated, external node_modules installation")
	}
	node, err := filepath.EvalSymlinks("/opt/homebrew/bin/node")
	if err != nil || !strings.HasPrefix(node, "/opt/homebrew/Cellar/node/") || strings.HasPrefix(node, work+"/") {
		return "", errors.New("expected external Homebrew Node")
	}
	libs, metadata, err := nodeLibraries(node)
	if err != nil {
		return "", err
	}
	*args = append(*args, "-D", "MODULES="+mods)
	*policy += `(allow file-read-metadata (path-ancestors (param "MODULES"))
`
	for i, path := range metadata {
		name := fmt.Sprintf("META%d", i)
		*args = append(*args, "-D", name+"="+path)
		*policy += ` (literal (param "` + name + `"))`
	}
	*policy += `)
 (allow file-read* file-map-executable (subpath (param "MODULES"))`
	for i, lib := range libs {
		name := fmt.Sprintf("LIB%d", i)
		*args = append(*args, "-D", name+"="+lib)
		*policy += ` (literal (param "` + name + `"))`
	}
	*policy += ")\n"
	cmd.Env = append(cmd.Env, "OPENSSL_CONF=/private/etc/ssl/openssl.cnf")
	cmd.Args = append([]string{node, entry}, cmd.Args[1:]...)
	return node, nil
}

// Resolve only Mach-O imports of the installed runtime, never the whole
// Homebrew prefix. Unknown layouts must fail closed.
func nodeLibraries(node string) ([]string, []string, error) {
	var metadata []string
	files := []string{node}
	seen := map[string]bool{node: true}
	for i := 0; i < len(files); i++ {
		f, err := macho.Open(files[i])
		if err != nil {
			return nil, nil, err
		}
		imports, err := f.ImportedLibraries()
		f.Close()
		if err != nil {
			return nil, nil, err
		}
		for _, lib := range imports {
			dir := filepath.Dir(files[i])
			switch {
			case strings.HasPrefix(lib, "/usr/lib/"), strings.HasPrefix(lib, "/System/Library/"):
				continue
			case strings.HasPrefix(lib, "@loader_path/"):
				lib = filepath.Join(dir, strings.TrimPrefix(lib, "@loader_path/"))
			case strings.HasPrefix(lib, "@rpath/"):
				lib = filepath.Join(dir, "../lib", strings.TrimPrefix(lib, "@rpath/"))
			case strings.HasPrefix(lib, "/opt/homebrew/opt/"), strings.HasPrefix(lib, "/opt/homebrew/Cellar/"):
			default:
				return nil, nil, fmt.Errorf("unsupported Node dependency %s", lib)
			}
			real, err := filepath.EvalSymlinks(lib)
			if err != nil || !strings.HasPrefix(real, "/opt/homebrew/Cellar/") || filepath.Ext(real) != ".dylib" {
				return nil, nil, errors.New("expected Homebrew library")
			}
			// dyld checks the Homebrew formula symlink and the version alias
			// before opening the resolved file.
			if rel, ok := strings.CutPrefix(lib, "/opt/homebrew/opt/"); ok {
				formula, _, _ := strings.Cut(rel, "/")
				metadata = append(metadata, "/opt/homebrew/opt/"+formula)
			}
			if alias := filepath.Join(filepath.Dir(real), filepath.Base(lib)); alias != real {
				metadata = append(metadata, alias)
			}
			if !seen[real] {
				seen[real] = true
				files = append(files, real)
			}
		}
	}
	return files[1:], metadata, nil
}
