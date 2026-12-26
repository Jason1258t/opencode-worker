#!/bin/sh
# Build the standalone programs in a new private directory.
set -eu
umask 077
if [ "$#" -ne 1 ]; then
  echo "usage: scripts/build.sh NEW_DIRECTORY" >&2
  exit 2
fi
mkdir -- "$1"
out=$(CDPATH= cd -- "$1" && pwd -P)
cd "$(dirname "$0")/.."
for module in worker analytics backend exchange dispatch search research; do
  (cd "$module" && go build -mod=readonly -trimpath -o "$out/" ./cmd/...)
done
printf 'Binaries in %s\n' "$out"
