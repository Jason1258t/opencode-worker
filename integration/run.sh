#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
profile=$(mktemp -d /tmp/forge.XXXXXXXX)
trap 'rm -rf "$profile"' EXIT
(cd ../frontend && npm run build)
(cd ../worker && go build -o "$profile/forge" ./cmd/forge-spirits)
go build -o "$profile/stand" .
./pki.sh "$profile"
"$profile/stand" "$profile"
