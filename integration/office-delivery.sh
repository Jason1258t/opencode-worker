#!/bin/sh
# From the repository root: ./integration/office-delivery.sh
# Before merging the delivery component, point only its trusted Go source at
# another checkout: FORGE_DELIVERY_WORKER=../forge-spirits-delivery/worker ./integration/office-delivery.sh
# Requires the Go modules in the local cache, Python 3 and Git. No network.
set -eu
umask 077
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
worker=$(CDPATH= cd -- "$here/../worker" && pwd -P)
delivery=$(CDPATH= cd -- "${FORGE_DELIVERY_WORKER:-$worker}" && pwd -P)
test -f "$delivery/cmd/forge-delivery/main.go" || {
  echo 'Missing forge-delivery. Set FORGE_DELIVERY_WORKER to the trusted worker source directory.' >&2
  exit 2
}
tmp=$(mktemp -d /tmp/forge-office.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
export GOWORK=off GOPROXY=off GOTOOLCHAIN=local
(cd "$worker" && go build -mod=readonly -buildvcs=false -o "$tmp/forge-office" ./cmd/forge-office)
(cd "$delivery" && go build -mod=readonly -buildvcs=false -o "$tmp/forge-delivery" ./cmd/forge-delivery)
cp "$worker/office/example.json" "$tmp/roster.json"
cd "$tmp"
python3 -I "$here/office-flow.py" "$@"
