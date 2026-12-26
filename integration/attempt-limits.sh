#!/bin/sh
# Run a cross-compiled runner.test under a fresh dynamic UID in its own
# delegated service. Use a disposable Linux host with systemd >= 254.
set -eu
[ "$#" = 2 ] || { echo "usage: $0 RUNNER_TEST SHA256" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "requires transient service privileges" >&2; exit 2; }
umask 077
stage=$(mktemp -d /run/forge-limit.XXXXXXXX)
trap 'rm -f "$stage/runner.test"; rmdir "$stage"' EXIT
cp "$1" "$stage/runner.test"
cd "$stage"
[ "${#2}" = 64 ] && [ "$(sha256sum runner.test | cut -d' ' -f1)" = "$2" ] || exit 1
chmod 0711 "$stage" "$stage/runner.test"
systemd-run --quiet --wait --collect --pipe --property=DynamicUser=yes \
  --property=MemoryMax=192M --property=CPUQuota=50% --property=TasksMax=96 \
  --property='Delegate=cpu memory pids' --property=DelegateSubgroup=supervisor \
  --property=RuntimeMaxSec=90 --setenv=FS_TEST_DELEGATION=1 --setenv=GOMAXPROCS=2 \
  -- "$stage/runner.test" -test.v -test.timeout=75s -test.run='^TestAttemptDelegation$'
