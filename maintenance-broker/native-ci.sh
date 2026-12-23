#!/usr/bin/env bash
# Disposable GitHub-hosted Linux only. Never run on home-server or self-hosted CI.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $(id -u) == 0 ]] || exit 2
src=$(cd -- "$(dirname -- "$0")" && pwd)
for target in /opt/ocw-maintenance /etc/ocw-maintenance /var/lib/ocw-maintenance /run/ocw-maintenance /run/ocw-maintenance-fixture /run/systemd/system/ocw-maintenance.socket /run/systemd/system/ocw-maintenance.service /run/systemd/system/ocw-screenshot.socket /run/systemd/system/ocw-screenshot.service; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Existing target; refusing fixture" >&2; exit 2; }
done
for group in ocw-maintenance ocwmaint-fixture-a ocwmaint-fixture-b; do
  ! getent group "$group" >/dev/null || exit 2
done
for name in ocwmaint-fixture-a ocwmaint-fixture-b; do
  ! id "$name" >/dev/null 2>&1 || exit 2
done
# Use transient runtime units only; refuse to replace any installed/vendor unit.
for unit in ocw-maintenance.socket ocw-maintenance.service ocw-screenshot.socket ocw-screenshot.service; do
  [[ $(systemctl show -p LoadState --value "$unit") == not-found ]] || exit 2
done
cleanup() {
  systemctl stop ocw-maintenance.socket ocw-maintenance.service ocw-screenshot.socket ocw-screenshot.service >/dev/null 2>&1 || true
  # GitHub destroys the isolated runner at job completion. Do not remove any host data.
}
trap cleanup EXIT
groupadd --system ocw-maintenance
useradd --system --no-create-home --groups ocw-maintenance ocwmaint-fixture-a
useradd --system --no-create-home --groups ocw-maintenance ocwmaint-fixture-b
a=$(id -u ocwmaint-fixture-a)
b=$(id -u ocwmaint-fixture-b)
install -d -o root -g root -m 0755 /opt/ocw-maintenance
install -d -o root -g root -m 0700 /etc/ocw-maintenance
install -o root -g root -m 0644 "$src/broker.py" "$src/client.py" /opt/ocw-maintenance/
install -o root -g root -m 0644 "$src/ocw-maintenance.service" "$src/ocw-maintenance.socket" /run/systemd/system/
printf '{"requesters":[%s,%s],"enabled":["screenshot.socket.start","screenshot.socket.status"],"auto":[]}\n' "$a" "$b" >/etc/ocw-maintenance/policy.json
chmod 0600 /etc/ocw-maintenance/policy.json
cat >/run/systemd/system/ocw-screenshot.socket <<'UNIT'
[Unit]
Description=Disposable no-capture fixture socket
[Socket]
ListenStream=/run/ocw-maintenance-fixture/screenshot.sock
SocketMode=0600
RemoveOnStop=yes
UNIT
cat >/run/systemd/system/ocw-screenshot.service <<'UNIT'
[Unit]
Description=Disposable fixture, not Chromium
[Service]
Type=oneshot
ExecStart=/bin/true
UNIT
systemctl daemon-reload
systemctl start ocw-maintenance.socket
client=(/usr/bin/python3 -I /opt/ocw-maintenance/client.py)
client_a() { runuser -u ocwmaint-fixture-a -- "${client[@]}" "$@"; }
client_b() { runuser -u ocwmaint-fixture-b -- "${client[@]}" "$@"; }
rid=$(/usr/bin/python3 -I -c 'import uuid; print(uuid.uuid4())')
req=(request --operation screenshot.socket.start --request-id "$rid")
receipt=$(client_a "${req[@]}" | jq -er '.result | select(.state=="pending") | .id')
[[ -n "$receipt" ]]
# Neither an unenrolled nor a different enrolled identity may read or approve the request.
if runuser -u nobody -- "${client[@]}" catalog; then exit 1; fi
if client_b status --id "$receipt"; then exit 1; fi
if client_a approve --id "$receipt" --operation screenshot.socket.start --uid "$a"; then exit 1; fi
if "${client[@]}" approve --id "$receipt" --operation screenshot.socket.start --uid "$b"; then exit 1; fi
if systemctl is-active --quiet ocw-screenshot.socket; then exit 1; fi
"${client[@]}" approve --id "$receipt" --operation screenshot.socket.start --uid "$a" | jq -e '.ok and .result.state=="approved"'
for _ in $(seq 1 30); do
  reply=$(client_a status --id "$receipt")
  if jq -e '.result.state=="succeeded"' <<<"$reply" >/dev/null; then break; fi
  sleep 0.2
done
jq -e '.result.state=="succeeded" and .result.exit_code==0' <<<"$reply" >/dev/null
systemctl is-active --quiet ocw-screenshot.socket
[[ $(stat -c '%U:%G:%a' /run/ocw-maintenance/control.sock) == root:ocw-maintenance:660 ]]
[[ $(stat -c '%U:%G:%a' /var/lib/ocw-maintenance) == root:root:700 ]]
runuser -u ocwmaint-fixture-a -- test ! -r /var/lib/ocw-maintenance/jobs.sqlite3
# Actual service restart: same request UUID cannot trigger a second privileged dispatch.
systemctl restart ocw-maintenance.service
client_a "${req[@]}" | jq -e --arg id "$receipt" '.result.id==$id and .result.state=="succeeded"' >/dev/null
# A symlink policy is rejected even when its destination is root-owned.
mv /etc/ocw-maintenance/policy.json /etc/ocw-maintenance/policy.good
ln -s policy.good /etc/ocw-maintenance/policy.json
if client_a catalog; then exit 1; fi
rm /etc/ocw-maintenance/policy.json
mv /etc/ocw-maintenance/policy.good /etc/ocw-maintenance/policy.json
client_a catalog | jq -e '.ok' >/dev/null
printf '%s\n' 'native fixture: actual systemd socket activation, scoped root operation, peer separation, private state, replay denial, policy symlink rejection passed'
