#!/usr/bin/env bash
# The fixed roots, accounts and system units below are for disposable GitHub runners ONLY.
set -euo pipefail
f=${1:?pass pinned Linux OpenCode binary path}
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_OS:-} == Linux ]] || exit 78
if [[ $EUID != 0 ]]; then
  exec sudo --preserve-env=GITHUB_ACTIONS,RUNNER_OS /bin/bash "$0" "$f" "${2:-/usr/bin/node}"
fi
# The GitHub setup-node payload is made available via a root-owned test-only path.
node=${2:-/usr/bin/node}
if [[ ! -x "$node" ]]; then echo "Missing fixed Node runtime"; exit 78; fi
id=$(tr -d '-' < /proc/sys/kernel/random/uuid | tr -d '\n')
root=/var/lib/ocw-ordinary-enrollment/$id
base=/opt/ocw-bounded-docs
cfg=/etc/ocw-bounded-docs/$id
svc=ocw-ordinary-bounded-docs@$id.service
trigger=ocw-ordinary-bounded-docs@$id.path
for dir in /var/lib/ocw-ordinary-enrollment "$base" /etc/ocw-bounded-docs; do
  [[ ! -e "$dir" && ! -L "$dir" ]]
done
for account in ocw-bounded-docs ocw-ordinary-request; do
  ! getent passwd "$account" >/dev/null
  ! getent group "$account" >/dev/null
done
mkdir -m 0755 /var/lib/ocw-ordinary-enrollment "$base" /etc/ocw-bounded-docs "$root"
trap '[[ -z ${broker:-} ]] || kill "$broker" 2>/dev/null || true
  systemctl stop "$trigger" "$svc" 2>/dev/null || true
  rm -f /run/systemd/system/ocw-ordinary-bounded-docs@.service /run/systemd/system/ocw-ordinary-bounded-docs@.path
  systemctl daemon-reload
  for u in ocw-ordinary-request ocw-bounded-docs; do userdel "$u" 2>/dev/null || true; done
  rm -rf /var/lib/ocw-ordinary-enrollment "$base" /etc/ocw-bounded-docs' EXIT
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin ocw-bounded-docs
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin ocw-ordinary-request
install -d -m 0755 "$root/operator" "$base/bin"
install -d -m 0700 "$cfg"
install -d -o ocw-bounded-docs -g ocw-bounded-docs -m 0700 "$root/runner"
sibling=/var/lib/ocw-ordinary-enrollment/00000000000000000000000000000000
install -d -m 0755 "$sibling"
install -d -o ocw-bounded-docs -g ocw-bounded-docs -m 0700 "$sibling/runner"
sudo -u ocw-bounded-docs sh -c 'umask 077; printf "%s\n" sibling-private > "$1/marker"' sh "$sibling/runner"
install -d -o ocw-ordinary-request -g ocw-bounded-docs -m 2750 "$root/request"
install -m 0755 "$f" "$base/bin/opencode"
install -m 0755 "$node" "$base/bin/node"
install -m 0644 ./*.mjs "$base"
( umask 077; printf '%s\n' fixture-model-token-ordinary-unit >"$cfg/inference" ); chmod 0400 "$cfg/inference"
# Test-only Node path replacement; service policy and runner entry remain unchanged.
sed 's#/usr/bin/node#/opt/ocw-bounded-docs/bin/node#g' deploy/ordinary-bounded-docs/ocw-ordinary-bounded-docs@.service >/run/systemd/system/ocw-ordinary-bounded-docs@.service
install -m 0644 deploy/ordinary-bounded-docs/ocw-ordinary-bounded-docs@.path /run/systemd/system/
systemctl daemon-reload
"$base/bin/node" test/ordinary-fixed-model-fixture.mjs "$root" "$(id -g ocw-bounded-docs)" &
broker=$!
for i in {1..100}; do test ! -f "$root/operator/broker-ready" || break; sleep .1; done
test -f "$root/operator/broker-ready"
systemctl start "$trigger"
# The runner cannot fake its root-owned request/claim or read the unrelated authority marker.
( umask 077; printf '%s\n' PRIVATE_TRACKER_BOUNDARY_MARKER >"$cfg/tracker-denied" )
sudo -u ocw-bounded-docs test ! -r "$cfg/tracker-denied"
sudo -u ocw-bounded-docs test ! -w "$root/operator"
sudo -u ocw-ordinary-request test ! -w "$root/operator"
# This is the only controller operation. No systemctl/sudo capability is delegated to the controller identity.
sudo -u ocw-ordinary-request sh -c 'umask 027; cat "$1" > "$2/.submit.tmp"; mv -n "$2/.submit.tmp" "$2/submit.json"' sh "$root/operator/request-fixture" "$root/request"
for i in {1..200}; do
  test "$(systemctl show "$svc" -p SubState --value)" != exited || break
  if systemctl is-failed --quiet "$svc"; then
    systemctl show "$svc" -p Result -p ExecMainStatus
    exit 78
  fi
  sleep .5
done
[[ $(systemctl show "$svc" -p SubState --value) == exited ]]
[[ $(systemctl show "$svc" -p ExecMainStatus --value) == 0 ]]
[[ $(systemctl show "$svc" -p MainPID --value) == 0 ]]
[[ $(stat --format=%u "$root/operator/claimed.json") == 0 ]]
[[ $(stat --format=%u "$root/runner/ordinary-docs-review.md") == "$(id -u ocw-bounded-docs)" ]]
[[ $(cat "$root/runner/ordinary-docs-review.md") == "Review the bounded public excerpt." ]]
[[ ! -e "$root/runner/must-not-execute" ]]
[[ $(cat "$root/operator/calls") == 2 ]]
invocation=$(systemctl show "$svc" -p InvocationID --value)
jq -e --arg actual "$invocation" '.invocation==$actual' "$root/operator/claimed.json" >/dev/null
# Independently verify that the runner unit has no live cgroup processes.
group=$(systemctl show "$svc" -p ControlGroup --value)
if [[ -n "$group" && -e "/sys/fs/cgroup$group/cgroup.events" ]]; then
  grep -qx 'populated 0' "/sys/fs/cgroup$group/cgroup.events"
fi
systemctl stop "$trigger" "$svc"
before=$(sha256sum "$root/operator/claimed.json")
! systemctl start "$svc"
[[ $(sha256sum "$root/operator/claimed.json") == "$before" ]]
[[ $(cat "$root/operator/calls") == 2 ]]
printf '%s\n' '{"independentUnitExit":true,"claims":1,"modelCalls":2,"candidateOnly":true,"secondStartRefused":true}'
