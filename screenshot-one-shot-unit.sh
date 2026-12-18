#!/usr/bin/env bash
# Run only from a reviewed root-owned directory containing the exact source archive extracted by root.
# This creates one transient unit and reads its status; no install, persistent unit, or worker change.
set -euo pipefail
test "$(id -u)" -eq 0
dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
[[ "$dir" =~ ^/run/ocw971-probe\.[a-zA-Z0-9]+$ ]]
[[ -f "$dir/screenshot-isolated-probe.mjs" ]]
[[ "$(stat -c '%u:%a' "$dir")" = 0:755 ]]
for f in screenshot-isolated-probe.mjs screenshot-fixture-runtime.mjs screenshot-job-contract.mjs browser-runtime.mjs browser-preflight.mjs screenshot-reviewed-fixture.mjs; do
  [[ -f "$dir/$f" && ! -L "$dir/$f" && "$(stat -c '%u:%a' "$dir/$f")" = 0:644 ]]
done
[[ "$(dpkg-query -W -f='${db:Status-Abbrev} ${Version}' google-chrome-stable)" = 'ii  159.0.8154.112-1' ]]
host_ns=$(readlink /proc/self/ns/net)
[[ "$host_ns" =~ ^net:\[[0-9]+\]$ ]]
unit="ocw971-probe-${dir##*.}"
systemd-run --system --unit="$unit" --service-type=exec --pipe --wait --collect --quiet \
  -p "User=$unit" -p DynamicUser=yes -p PrivateNetwork=yes -p IPAddressDeny=any -p IPAddressAllow=localhost \
  -p PrivateTmp=yes -p PrivateDevices=yes -p NoNewPrivileges=yes -p RestrictSUIDSGID=yes \
  -p ProtectSystem=strict -p ProtectHome=yes -p ProtectKernelTunables=yes \
  -p ProtectKernelModules=yes -p ProtectControlGroups=yes -p ProtectProc=invisible \
  -p 'InaccessiblePaths=-/var/lib/ocworker -/run/user -/run/docker.sock -/run/systemd/private -/run/ocw-updater' \
  -p 'CapabilityBoundingSet=' -p UMask=0077 -p MemoryMax=1G -p TasksMax=128 \
  -p LimitCORE=0 -p RuntimeMaxSec=100 -p TimeoutStopSec=5 -p KillMode=control-group \
  /usr/bin/env -i HOME=/tmp TMPDIR=/tmp PATH=/usr/bin:/bin OCW_PROBE_HOST_NET_NAMESPACE="$host_ns" \
  /usr/bin/node "$dir/screenshot-isolated-probe.mjs"
