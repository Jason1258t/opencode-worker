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
id=$(cut -c1-18 < /proc/sys/kernel/random/uuid | tr -d -- '-\n')
account=ocw-bdoc-$id
sibling_account=ocw-bdoc-0000000000000000
root=/var/lib/ocw-ordinary-ci-enrollment/$id
base=/opt/ocw-bounded-docs
cfg=/etc/ocw-bounded-docs/$id
svc=ocw-ordinary-bounded-docs@$id.service
trigger=ocw-ordinary-bounded-docs@$id.path
unit_root=/run/systemd/system
unit_service=$unit_root/ocw-ordinary-bounded-docs@.service
unit_path=$unit_root/ocw-ordinary-bounded-docs@.path
proof_dir=/var/lib/ocw-ordinary-ci-enrollment
config_dir=/etc/ocw-bounded-docs
owned_dirs=()
owned_units=()
owned_users=()
owned_ids=()
owned_group_ids=()
registered=0
broker=
die() { printf '%s\n' "$*" >&2; exit 78; }
absent() { [[ ! -e "$1" && ! -L "$1" ]]; }
db_missing() {
  local rc=0
  getent "$1" "$2" >/dev/null || rc=$?
  [[ $rc == 2 ]]
}
for path in "$proof_dir" "$base" "$config_dir" "$unit_service" "$unit_path"; do
  absent "$path" || die "Fixture resource already exists: $path"
done
for u in "$account" "$sibling_account" ocw-ordinary-request; do
  db_missing passwd "$u" && db_missing group "$u" || die "Fixture account or group already exists: $u"
done
[[ $(systemctl show "$svc" -p LoadState --value || :) == not-found ]] || die 'Fixture service already registered'
[[ $(systemctl show "$trigger" -p LoadState --value || :) == not-found ]] || die 'Fixture path already registered'
cleanup() {
  local result=$? failed=0 p u g i active
  trap - EXIT
  set +e
  if [[ -n $broker ]]; then
    if jobs -pr | grep -Fxq "$broker"; then kill "$broker" || failed=1; fi
    wait "$broker" 2>/dev/null || :
    if jobs -pr | grep -Fxq "$broker"; then failed=1; fi
  fi
  if ((registered)); then
    systemctl stop "$trigger" "$svc" || failed=1
    for p in "$svc" "$trigger"; do
      active=$(systemctl show "$p" -p ActiveState --value)
      if [[ $active == failed ]]; then
        systemctl reset-failed "$p" || failed=1
      elif [[ $active != inactive ]]; then
        failed=1
      fi
    done
    if [[ -n ${group:-} && -e /sys/fs/cgroup$group/cgroup.events ]]; then
      grep -qx 'populated 0' "/sys/fs/cgroup$group/cgroup.events" || failed=1
    fi
  fi
  if ((failed)); then echo 'Fixture stop not confirmed; retaining evidence'; exit 78; fi
  for p in "${owned_units[@]}"; do rm -f -- "$p" && absent "$p" || failed=1; done
  if ((registered)); then
    systemctl daemon-reload || failed=1
    for p in "$svc" "$trigger"; do
      [[ $(systemctl show "$p" -p LoadState --value || :) == not-found ]] || failed=1
    done
  fi
  for i in "${!owned_users[@]}"; do
    u=${owned_users[i]}
    if [[ $(id -u "$u") != "${owned_ids[i]-}" || $(getent group "$u" | cut -d: -f3) != "${owned_group_ids[i]-}" ]]; then
      failed=1
      continue
    fi
    userdel "$u" || failed=1
    if ! db_missing group "$u"; then
      g=$(getent group "$u" | cut -d: -f3)
      [[ $g == "${owned_group_ids[i]-}" ]] && groupdel "$u" || failed=1
    fi
    if ! db_missing passwd "$u" || ! db_missing group "$u"; then failed=1; fi
  done
  for p in "${owned_dirs[@]}"; do rm -rf -- "$p" && absent "$p" || failed=1; done
  if ((failed)); then echo 'Fixture cleanup not confirmed'; exit 78; fi
  printf '%s\n' '{"cleanup":"confirmed"}'
  exit "$result"
}
trap cleanup EXIT
for path in "$proof_dir" "$base" "$config_dir"; do
  mkdir -m 0755 -- "$path"
  owned_dirs+=("$path")
done
mkdir -m 0755 -- "$root"
for u in "$account" "$sibling_account" ocw-ordinary-request; do
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$u"
  owned_users+=("$u")
  owned_ids+=("$(id -u "$u")")
  owned_group_ids+=("$(id -g "$u")")
done
install -d -m 0755 "$base/bin"
install -d -o root -g "$account" -m 2750 "$root/operator"
install -d -m 0700 "$cfg"
install -d -o "$account" -g "$account" -m 0700 "$root/runner"
sibling=/var/lib/ocw-ordinary-ci-enrollment/0000000000000000
install -d -m 0755 "$sibling"
install -d -o "$sibling_account" -g "$sibling_account" -m 0700 "$sibling/runner"
sudo -u "$sibling_account" sh -c 'umask 077; printf "%s\n" sibling-private > "$1/marker"' sh "$sibling/runner"
install -d -o ocw-ordinary-request -g ocw-ordinary-request -m 2750 "$root/request"
install -m 0755 "$f" "$base/bin/opencode"
install -m 0755 "$node" "$base/bin/node"
install -m 0644 ./*.mjs "$base"
bash ./copy-runtime-domains.sh "$PWD" "$base"
( umask 077; printf '%s\n' fixture-model-token-ordinary-unit >"$cfg/inference" ); chmod 0400 "$cfg/inference"
# Root-only current-boot marker opts into the disposable proof, never the ordinary runner.
jq -cn --arg boot "$(cat /proc/sys/kernel/random/boot_id)" '{schema:1,disposableProof:true,boot:$boot}' >"$root/operator/fixture.json"
chmod 0640 "$root/operator/fixture.json"
# Create filenames exclusively; cleanup only names this invocation actually created.
for path in "$unit_service" "$unit_path"; do
  ( set -o noclobber; : >"$path" )
  owned_units+=("$path")
done
sed 's#/usr/bin/node#/opt/ocw-bounded-docs/bin/node#g' deploy/ordinary-bounded-docs/ocw-ordinary-bounded-docs@.service >"$unit_service"
cat deploy/ordinary-bounded-docs/ocw-ordinary-bounded-docs@.path >"$unit_path"
registered=1
systemctl daemon-reload
"$base/bin/node" test/ordinary-fixed-model-fixture.mjs "$root" "$(id -g "$account")" &
broker=$!
for i in {1..100}; do test ! -f "$root/operator/broker-ready" || break; sleep .1; done
test -f "$root/operator/broker-ready"
systemctl start "$trigger"
# The runner cannot fake its root-owned request/claim or read the unrelated authority marker.
( umask 077; printf '%s\n' PRIVATE_TRACKER_BOUNDARY_MARKER >"$cfg/tracker-denied" )
sudo -u "$account" test ! -r "$cfg/tracker-denied"
sudo -u "$account" test ! -r "$sibling/runner/marker"
sudo -u "$account" test ! -w "$root/operator"
sudo -u ocw-ordinary-request test ! -w "$root/operator"
# This is the only controller operation. No systemctl/sudo capability is delegated to the controller identity.
sudo -u ocw-ordinary-request sh -c 'umask 027; cat "$1" > "$2/.submit.tmp"; mv -n "$2/.submit.tmp" "$2/submit.json"' sh "$root/request/request-fixture" "$root/request"
for i in {1..200}; do
  test "$(systemctl show "$svc" -p SubState --value)" != exited || break
  if systemctl is-failed --quiet "$svc"; then
    systemctl show "$svc" -p Result -p ExecStartPre -p ExecMainStatus
    journalctl -u "$svc" -n 16 --no-pager
    exit 78
  fi
  sleep .5
done
[[ $(systemctl show "$svc" -p SubState --value) == exited ]]
[[ $(systemctl show "$svc" -p ExecMainStatus --value) == 0 ]]
[[ $(systemctl show "$svc" -p MainPID --value) == 0 ]]
[[ $(stat --format=%u "$root/operator/claimed.json") == 0 ]]
[[ $(stat --format=%u "$root/runner/ordinary-docs-review.md") == "$(id -u "$account")" ]]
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
if systemctl start "$svc"; then die 'Replay unexpectedly launched'; fi
[[ $(systemctl show "$svc" -p Result --value) == exit-code ]]
grep -q 'status=78' <<<"$(systemctl show "$svc" -p ExecStartPre --value)" || die 'Replay failed before the expected root claim exit'
[[ $(sha256sum "$root/operator/claimed.json") == "$before" ]]
[[ $(cat "$root/operator/calls") == 2 ]]
printf '%s\n' '{"independentUnitExit":true,"claims":1,"modelCalls":2,"candidateOnly":true,"secondStartRefused":true}'
