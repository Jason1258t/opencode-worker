package main

import (
	"context"
	"os/exec"
)

const tools = "/Library/Developer/CommandLineTools"
const python = tools + "/usr/bin/python3"

const policy = `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow file-read-metadata file-test-existence
 (path-ancestors (param "WORK")) (path-ancestors (param "TMP"))
 (path-ancestors (param "TOOLS")) (literal "/var") (literal "/tmp") (literal "/etc"))
(allow file-read* file-map-executable
 (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib")
 (subpath "/System/Library") (subpath (param "TOOLS")))
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/zero")
 (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/localtime")
 (literal "/private/var/select/sh") (literal (param "ENTRY")) (subpath (param "WORK")))
(allow file-write-data (literal "/dev/null"))
(allow file-read* file-write* (subpath (param "TMP")))
(deny network*)`

func sandbox(ctx context.Context, work, tmp, entry, p string) (*exec.Cmd, error) {
	cmd := exec.CommandContext(ctx, "/usr/bin/sandbox-exec", "-D", "WORK="+work, "-D", "TMP="+tmp, "-D", "ENTRY="+entry, "-D", "TOOLS="+tools, "-p", policy, python, "-I", "-B", entry, p)
	return guest(cmd, work, tmp, tools+"/usr/bin:/usr/bin:/bin"), nil
}
