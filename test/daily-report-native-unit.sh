#!/usr/bin/env bash
# Synthetic, ephemeral GitHub-hosted CI only. No installation on desktop or worker hosts.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "$(uname -s)" = Linux
test "$(ps -o comm= 1 | tr -d '[:space:]')" = systemd
node_bin="$(command -v node)"
if ! test -x /usr/bin/getfacl; then
  sudo apt-get update -qq
  sudo apt-get install -y acl
fi
fixture_root="$(sudo mktemp -d /var/lib/ocw-daily-native.XXXXXXXX)"
suffix=${fixture_root##*.}
suffix=$(printf '%s' "$suffix" | tr '[:upper:]' '[:lower:]')
controller="ocwdc-$suffix"
runner="ocwdr-$suffix"
unit="ocw-daily-proof-$suffix"
stage="$(mktemp -d "$RUNNER_TEMP/ocw-daily-native-units.XXXXXXXX")"
publisher="ocwdp-$suffix"
publication="$unit-publish.service"
publisher_created=0
controller_created=0
runner_created=0
trap 'cleanup' EXIT
cleanup() {
  local status=$?
  trap - EXIT
  sudo systemctl stop "$publication" >/dev/null 2>&1 || true
  sudo systemctl clean --what=state "$publication" >/dev/null 2>&1 || true
  sudo systemctl disable --runtime "$publication" >/dev/null 2>&1 || true
  if test "$publisher_created" = 1; then sudo userdel "$publisher" >/dev/null 2>&1 || true; fi
  sudo systemctl stop "$unit.path" "$unit.service" >/dev/null 2>&1 || true
  sudo systemctl reset-failed "$unit.service" >/dev/null 2>&1 || true
  sudo systemctl disable --runtime "$unit.path" "$unit.service" >/dev/null 2>&1 || true
  sudo systemctl daemon-reload >/dev/null 2>&1 || true
  [[ "$fixture_root" =~ ^/var/lib/ocw-daily-native\.[a-zA-Z0-9]+$ ]] && sudo rm -rf -- "$fixture_root"
  if test "$runner_created" = 1; then sudo userdel "$runner" >/dev/null 2>&1 || true; fi
  if test "$controller_created" = 1; then sudo userdel "$controller" >/dev/null 2>&1 || true; fi
  rm -rf -- "$stage"
  exit "$status"
}
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$controller"
controller_created=1
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$runner"
runner_created=1
controller_uid="$(id -u "$controller")"
runner_uid="$(id -u "$runner")"
test "$controller_uid" != "$runner_uid"
host_net_ns="$(stat -Lc '%i' /proc/self/ns/net)"
sudo chmod 0755 "$fixture_root"
sudo install -d -o "$controller" -g "$runner" -m 2750 "$fixture_root/input"
sudo install -d -o "$runner" -g "$controller" -m 2750 "$fixture_root/output"
sudo install -d -o "$controller" -g "$controller" -m 0700 "$fixture_root/control"
printf '%s' controller-ok >"$stage/health"
sudo install -o "$controller" -g "$controller" -m 0600 "$stage/health" "$fixture_root/control/health"
sudo install -o root -g root -m 0644 test/daily-report-native-fixture.mjs "$fixture_root/fixture.mjs"
cat >"$stage/$unit.service" <<UNIT
[Unit]
Description=OCW fixed-command separate UID fixture

[Service]
Type=oneshot
User=$runner
Group=$runner
ExecStart=$node_bin $fixture_root/fixture.mjs runner $fixture_root $controller_uid $runner_uid $host_net_ns
UMask=0077
NoNewPrivileges=yes
PrivateUsers=yes
PrivateNetwork=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
InaccessiblePaths=$fixture_root/control
ReadWritePaths=$fixture_root/output
MemoryMax=128M
TasksMax=32
TimeoutStartSec=10s
UNIT
cat >"$stage/$unit.path" <<UNIT
[Unit]
Description=OCW request handoff fixture

[Path]
PathChanged=$fixture_root/input/request.json
Unit=$unit.service
TriggerLimitIntervalSec=30s
TriggerLimitBurst=8
UNIT
sudo install -o root -g root -m 0644 "$stage/$unit.service" "$stage/$unit.path" "$fixture_root/"
sudo systemd-analyze verify "$fixture_root/$unit.path" "$fixture_root/$unit.service"
sudo systemctl link --runtime "$fixture_root/$unit.path" "$fixture_root/$unit.service"
sudo systemctl daemon-reload
sudo systemctl start "$unit.path"
run_controller() {
  sudo -u "$controller" -- "$node_bin" "$fixture_root/fixture.mjs" "$1" "$fixture_root" "${@:2}"
}
wait_receipt() {
  local id=$1
  for i in {1..40}; do
    if run_controller receipt "$id" "$runner_uid" >/dev/null 2>&1 &&
       test "$(systemctl show -p ActiveState --value "$unit.service")" = inactive &&
       test "$(systemctl show -p Result --value "$unit.service")" = success; then return; fi
    sleep .2
  done
  systemctl show "$unit.service" -p ActiveState -p Result -p ExecMainCode -p ExecMainStatus
  sudo journalctl -u "$unit.service" -n 25 --no-pager
  return 1
}
ok=11111111111111111111111111111111
rejected=22222222222222222222222222222222
recovered=33333333333333333333333333333333
last=44444444444444444444444444444444
run_controller submit "$ok" ordinary
test "$(sudo stat -c %u "$fixture_root/input/request.json")" = "$controller_uid"
wait_receipt "$ok"
run_controller submit "$rejected" reject
found=0
for i in {1..40}; do
  if test "$(systemctl show -p ActiveState --value "$unit.service")" = failed &&
     test "$(systemctl show -p ExecMainStatus --value "$unit.service")" = 65; then found=1; break; fi
  sleep .2
done
if test "$found" != 1; then
  sudo journalctl -u "$unit.service" -n 25 --no-pager; exit 1
fi
# The previous result belongs to its own request and survives the invalid request.
run_controller receipt "$ok" "$runner_uid"
! run_controller receipt "$rejected" "$runner_uid" >/dev/null 2>&1
sudo systemctl stop "$unit.path"
sudo systemctl reset-failed "$unit.service"
run_controller submit "$recovered" ordinary
sudo systemctl restart "$unit.service"
wait_receipt "$recovered"
sudo systemctl start "$unit.path"
run_controller submit "$last" ordinary
wait_receipt "$last"
systemctl is-active --quiet "$unit.path"
systemctl show --property=Version --value >/dev/null
test "$(systemctl show -p PrivateUsers --value "$unit.service")" = yes
test "$(systemctl show -p PrivateNetwork --value "$unit.service")" = yes
test "$(systemctl show -p ProtectSystem --value "$unit.service")" = strict
printf '%s\n' '{"nativeSystemd":true,"distinctHostUid":true,"fixedRunner":true,"typedHandoff":true,"rejectedCommand":true,"restartRecovered":true,"controllerAndManagerHealthy":true,"sandbox":true}'

# Реальный LoadCredential и штатный запуск без входного дня и внешней сети.
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$publisher"
publisher_created=1
sudo install -m 0644 daily-report{,-input,-publisher,-service}.mjs "$fixture_root/"
sudo install -d -o "$controller" -g "$publisher" -m 2750 "$fixture_root/inbox"
sudo touch "$fixture_root/enabled"
cat >"$stage/environment" <<ENV
OCW_DAILY_EXPORTER_UID=$controller_uid
OCW_DAILY_RUNNER_UID=$runner_uid
OCW_DAILY_PUBLISH=1
OCW_DAILY_FIRST_DATE=2020-01-01
OCW_DAILY_REPORT_TZ=UTC
OCW_PACK_REPORT_ORIGIN=https://pack.invalid
ENV
sudo install -m 0600 "$stage/environment" "$fixture_root/environment"
sed -e "s|/etc/ocw-daily-publisher|$fixture_root|g" \
    -e "s|/opt/ocw-daily-publisher|$fixture_root|g" \
    -e "s|/usr/bin/node|$node_bin|" \
    -e "s|=ocw-daily-report$|=$publisher|" \
    -e "s|^StateDirectory=.*|StateDirectory=$unit|" \
    -e "s|^ReadOnlyPaths=.*|BindReadOnlyPaths=$fixture_root/inbox:/var/lib/ocw-daily-inbox|" \
    deploy/daily-report/ocw-daily-publisher.service >"$stage/$publication"
cat >>"$stage/$publication" <<UNIT
PrivateNetwork=yes
ExecStartPre=/usr/bin/getfacl -cnE %d/pack-daily-reports
ExecStartPre=/usr/bin/test -r %d/pack-daily-reports
ExecStartPre=/usr/bin/sleep 8
UNIT
sudo install -m 0644 "$stage/$publication" "$fixture_root/"
sudo systemctl link --runtime "$fixture_root/$publication"
sudo systemctl daemon-reload
test "$(systemctl show -p PrivateNetwork --value "$publication")" = yes
test "$(systemctl show -p User --value "$publication")" = "$publisher"
db="/var/lib/$unit/outbox.sqlite"
if sudo systemctl start "$publication"; then exit 1; fi
sudo test ! -e "$db"
sudo systemctl reset-failed "$publication"
dummy="tfc_daily_0123456789ab_$(printf '%043d' 0)"
printf '%s' "$dummy" >"$stage/dummy"
source_file="$fixture_root/pack-daily-reports"
sudo install -m 0400 "$stage/dummy" "$source_file"
sudo -u "$publisher" test ! -r "$source_file"
# Лишняя запись ACL при той же маске должна остановить запуск до SQLite.
sudo mkdir "$fixture_root/unsafe"
unsafe="$fixture_root/unsafe/pack-daily-reports"
reject_unsafe_copy() {
  sudo -u "$publisher" test -r "$unsafe"
  (cd "$fixture_root" && sudo -u "$publisher" env CREDENTIALS_DIRECTORY="$fixture_root/unsafe" STATE_DIRECTORY="$fixture_root" \
  "$node_bin" --input-type=module -e '
    const { publishOnce } = await import(process.env.STATE_DIRECTORY + "/daily-report-service.mjs");
    import assert from "node:assert/strict";
    await assert.rejects(publishOnce({...process.env,OCW_DAILY_EXPORTER_UID:process.argv[1],
      OCW_DAILY_RUNNER_UID:process.argv[2],OCW_DAILY_PUBLISH:"1",OCW_DAILY_FIRST_DATE:"2020-01-01",
      OCW_DAILY_REPORT_TZ:"UTC",OCW_PACK_REPORT_ORIGIN:"https://pack.invalid"}), /Invalid scoped credential file/);
  ' "$controller_uid" "$runner_uid")
  sudo test ! -e "$fixture_root/outbox.sqlite"
}
# Каждая копия доступна издателю, но имеет лишнее полномочие или запись.
for extra in "u:$runner:r" "g:$runner:r" "g::r" "o::r" "u:$controller:---"; do
  sudo install -m 0400 "$stage/dummy" "$unsafe"
  sudo setfacl -m "u:$publisher:r,$extra" "$unsafe"
  reject_unsafe_copy
done
sudo install -m 0440 -g "$publisher" "$stage/dummy" "$unsafe"
reject_unsafe_copy
printf '%s\n' '{"rejectedCredentialVariants":6}'

sudo systemctl start "$publication" &
start_job=$!
pid=0
for _ in {1..100}; do
  candidate="$(systemctl show -p ControlPID --value "$publication")"
  if test "$candidate" -gt 1 && test "$(sudo readlink "/proc/$candidate/exe" || true)" = /usr/bin/sleep; then
    pid=$candidate
    break
  fi
  sleep 0.1
done
if test "$pid" -le 1; then
  sudo journalctl -u "$publication" -o cat --no-pager | grep -E '^(user|mask|group|other):|status=[0-9]+|^daily-report-publisher: unavailable$' || true
  exit 1
fi
credential_dir="$(sudo awk -v RS='\0' -F= '$1=="CREDENTIALS_DIRECTORY" {print $2}' "/proc/$pid/environ")"
test -n "$credential_dir"
copy="/proc/$pid/root$credential_dir/pack-daily-reports"
sudo cmp "$source_file" "$copy"
check_copy() {
  sudo nsenter --target "$pid" --mount -- setpriv --reuid "$1" --regid "$1" --clear-groups /usr/bin/test "${@:2}" "$credential_dir/pack-daily-reports"
}
check_copy "$publisher" -r
for account in "$controller" "$runner"; do
  sudo -u "$account" test ! -r "$source_file"
  check_copy "$account" ! -r
done
sudo -u "$runner" test ! -x "$fixture_root/inbox"
wait "$start_job"
sudo test -s "$db"
for account in "$controller" "$runner"; do
  sudo -u "$account" test ! -r "$db"
done
sudo journalctl -u "$publication" -o cat --no-pager >"$stage/log"
grep -Fq '"state":"build-blocked"' "$stage/log"
if grep -Fq "$dummy" "$stage/log"; then exit 1; fi
sudo systemctl stop "$publication"
sudo systemctl clean --what=state "$publication"
sudo test ! -e "$db"
printf '%s\n' '{"nativePublisher":true,"missingCredentialDenied":true,"privateCopy":true,"missingDayBlocked":true}'
