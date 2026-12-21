#!/usr/bin/env bash
# Только одноразовая VM GitHub. Все четыре процесса запускаются без привилегий.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${OCW_RUNNER_KIND:-}" = github-hosted
test "$(uname -m)" = x86_64
test "$(ps -p 1 -o comm=)" = systemd
test "$(git -C "$1" rev-parse HEAD)" = c203a46e4bb4c1f8cbcddf2d95806a6f0d2b2138
for id in 10481 10482 10483 10484; do
  if getent passwd "$id" || getent group "$id" || pgrep -u "$id"; then exit 1; fi
done
archive="$RUNNER_TEMP/opencode-linux-x64.tar.gz"
printf '%s  %s\n' 66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e "$archive" | shasum -a 256 -c -
stage="$(mktemp -d "$RUNNER_TEMP/combined.XXXXXXXX")"
git archive --prefix=worker/ HEAD | tar -xf - -C "$stage"
git -C "$1" archive --prefix=pack/ HEAD pack-server | tar -xf - -C "$stage"
tar -xzf "$archive" -C "$stage" opencode
node_bin="$(realpath "$(command -v node)")"
root="$(sudo mktemp -d /opt/ocw-pair.XXXXXXXX)"
suffix=${root##*.}
operator="ordinary-operator-$suffix.service"
observer="ordinary-observer-$suffix.service"
controller="ordinary-controller-$suffix.service"
editor=''
phase=prepare
cleanup() {
  local status=$?
  trap - EXIT
  if [[ $status != 0 ]]; then
    echo "Ошибка этапа $phase, строка ${BASH_LINENO[0]}" >&2
    sudo journalctl -u "$operator" -u "$observer" -u "$controller" -n 40 --no-pager || true
    if [[ ${name:-} =~ ^ocw-[0-9a-f]{32}-1\.service$ ]]; then sudo journalctl -u "$name" -n 25 --no-pager || true; fi
  fi
  if [[ -n $editor ]]; then sudo systemctl stop "$editor" || true; fi
  sudo systemctl stop "$operator" "$observer" "$controller" || true
  if [[ $root =~ ^/opt/ocw-pair\.[a-zA-Z0-9]{8}$ ]]; then sudo rm -rf -- "$root"; fi
  exit "$status"
}
trap cleanup EXIT
sudo cp -a --no-preserve=ownership "$stage/." "$root/"
sudo chmod 0755 "$root"
sudo install -d -o 10481 -g 10482 -m 0700 "$root/control"
sudo install -d -o 10481 -g 10483 -m 2750 "$root/admission"
sudo install -d -o 10481 -g 10482 -m 0750 "$root/shared"
sudo install -d -o 10481 -g 10482 -m 0755 "$root/input"
sudo install -d -o 10482 -g 10482 -m 0711 "$root/witness"
sudo install -d -o 10484 -g 10482 -m 0711 "$root/operator"
sudo install -d -o 10482 -g 10483 -m 2750 "$root/grant"
sudo install -d -o 10483 -g 10482 -m 2750 "$root/output"
sudo install -d -o "$(id -u)" -g "$(id -g)" -m 0755 "$root/monitor"
phase=observer
base=(--service-type=exec --property=PrivateNetwork=yes --property=PrivateTmp=yes
  --property=ProtectHome=yes --property=ProtectSystem=strict --property=NoNewPrivileges=yes
  '--property=CapabilityBoundingSet=CAP_SETUID CAP_SETGID' --property=PrivateDevices=yes --property=RestrictSUIDSGID=yes
  --property=TasksMax=256 --property=RuntimeMaxSec=110 --property=MemoryMax=2G
  --setenv=OCW_UNIT_ROOT="$root" --working-directory="$root")
sudo systemd-run "${base[@]}" --unit="$observer" \
  -p "InaccessiblePaths=$root/operator" -p "ReadWritePaths=$root/witness $root/grant" /usr/bin/setpriv --reuid=10482 --regid=10482 --clear-groups "$node_bin" "$root/worker/test/local-edit-observer.mjs"
wait_path() {
  for ((i=0;i<${2:-300};i++)); do
    if test -e "$1"; then return; fi
    if [[ -n ${pid:-} && ! -d /proc/$pid ]]; then wait "$pid"; exit 1; fi
    sleep .1
  done
  echo "Не получен сигнал ${1##*/}" >&2
  exit 1
}
wait_path "$root/witness/proof.sock"
phase=operator
sudo systemd-run "${base[@]}" --unit="$operator" --wait --pipe \
  -p "ReadWritePaths=$root/operator" \
  -p "InaccessiblePaths=$root/admission $root/grant -/run/dbus -/run/systemd/private -/run/user -/run/docker.sock -/run/containerd" \
  /usr/bin/setpriv --reuid=10484 --regid=10482 --clear-groups "$node_bin" "$root/worker/test/ordinary-operator.mjs" &
operator_pid=$!
wait_path "$root/operator/proof.sock"
operator_id=$(systemctl show -p InvocationID --value "$operator")
[[ $operator_id =~ ^[0-9a-f]{32}$ ]]
printf %s "$operator_id" > "$root/monitor/operator-start"
phase=controller
sudo systemd-run "${base[@]}" --unit="$controller" \
  -p "ReadWritePaths=$root/control $root/admission $root/input $root/shared" --setenv=HOME="$root/control" \
  --setenv=OCW_PACK_DEV_MODULE="$root/pack/pack-server/lib/dev.mjs" --wait --pipe \
  /usr/bin/setpriv --reuid=10481 --regid=10482 --clear-groups "$node_bin" --test "$root/worker/test/ordinary-evidence-pack-proof.mjs" &
pid=$!
wait_path "$root/input/unit"
phase=identity
name=$(cat "$root/input/unit")
[[ $name =~ ^ocw-[0-9a-f]{32}-1\.service$ ]]
if systemctl is-active --quiet "$name"; then exit 1; fi
phase=editor
systemctl is-active --quiet "$observer"
sudo systemd-run "${base[@]}" --unit="${name:?}" \
  -p "JoinsNamespaceOf=$observer" -p "ReadWritePaths=$root/output" \
  -p "InaccessiblePaths=$root/operator -/run/dbus -/run/systemd/private -/run/user -/run/docker.sock -/run/containerd" \
  -p RemainAfterExit=yes -p ExitType=cgroup \
  /usr/bin/setpriv --reuid=10483 --regid=10483 --clear-groups "$node_bin" "$root/worker/test/ordinary-hosted-editor.mjs" "$root/input/input.json"
editor=$name
phase=execution
sudo touch "$root/started"
# Наблюдения только за этой службой. Ни одна роль не выбирает команду или поля.
properties=Id,LoadState,ActiveState,SubState,MainPID,ExecMainPID,ExecMainStartTimestampMonotonic,Result,ExecMainCode,ExecMainStatus,ControlGroup,InvocationID,RemainAfterExit,ExitType,ExecStart,PrivateNetwork,NoNewPrivileges
for ((i=1;i<=1100;i++)); do
  if test -e "$root/input/stop"; then break; fi
  if [[ ! -d /proc/$pid ]]; then wait "$pid"; exit 1; fi
  {
    printf 'Sequence=%s\n' "$i"
    systemctl show --property="$properties" "$editor"
  } >"$root/monitor/state.tmp"
  mv "$root/monitor/state.tmp" "$root/monitor/state"
  sleep .1
done
test -e "$root/input/stop"
phase=stop
id=$(cat "$root/input/stop")
[[ $id =~ ^[0-9a-f]{32}$ ]]
test "$(systemctl show -p InvocationID --value "$editor")" = "$id"
test "$(systemctl show -p SubState --value "$editor")" = exited
sudo systemctl stop "$editor"
test "$(systemctl show -p ActiveState --value "$editor" || true)" = inactive
printf %s "$id" | sudo tee "$root/stopped" >/dev/null
phase=operator-exit
wait "$operator_pid"
printf %s "$operator_id" > "$root/monitor/operator-exit.tmp"
mv "$root/monitor/operator-exit.tmp" "$root/monitor/operator-exit"
phase=controller-exit
wait "$pid"
echo "Оператор завершился успешно после проверки результата редактора"
