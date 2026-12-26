#!/bin/sh
# Use a private tmpfs in a new mount namespace.
set -eu
cd "$(dirname "$0")"
dir=$(mktemp -d)
trap 'if test -f "$dir/probe"; then unlink "$dir/probe"; fi; rmdir "$dir/volume" "$dir"' EXIT
mkdir "$dir/volume"
if test "$#" -gt 0; then
    probe=$(realpath "$1")
    test -x "$probe"
else
    probe="$dir/probe"
    go test -c -o "$probe" .
fi
unset FS_PROJECTS_DIR
unshare --user --map-root-user --mount --propagation private sh -eu -c '
    mount -t tmpfs -o size=8m,mode=0700,nosuid,nodev tmpfs "$1"
    FS_TEST_STORAGE_TMPFS=$(realpath "$1")
    export FS_TEST_STORAGE_TMPFS
    exec "$2" -test.v -test.timeout=90s -test.run="^TestIsolatedFullVolume$"
' sh "$dir/volume" "$probe"
