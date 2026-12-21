#!/usr/bin/env bash
# Synthetic, ephemeral GitHub-hosted CI only. No installation on desktop or worker hosts.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "$(uname -s)" = Linux
scenario="${1:-dispatch}"
case "$scenario" in dispatch|pre-cancel|witness|witness-failure|controller-canary) ;; *) exit 64 ;; esac
ordered="${OCW_NATIVE_ORDER:-}"
case "$ordered" in
  "") ;;
  cancel-first|commit-first) test "$scenario" = controller-canary ;;
  *) exit 64 ;;
esac
test "$(ps -o comm= 1 | tr -d '[:space:]')" = systemd
node_bin="$(command -v node)"
fixture_root="$(sudo mktemp -d /var/lib/ocw-isolated-native.XXXXXXXX)"
suffix=${fixture_root##*.}
suffix=$(printf '%s' "$suffix" | tr '[:upper:]' '[:lower:]')
controller="ocwdc-$suffix"
runner="ocwdr-$suffix"
witness="ocwdw-$suffix"
unit="ocw-isolated-proof-$suffix"
unit_lifecycle="$unit-lifecycle"
stage="$(mktemp -d "$RUNNER_TEMP/ocw-isolated-native-units.XXXXXXXX")"
controller_created=0
runner_created=0
witness_created=0
ordered_pid=""
trap 'cleanup' EXIT
cleanup() {
  local status=$?
  trap - EXIT
  if test -n "$ordered_pid"; then wait "$ordered_pid" || cat "$stage/ordered.log"; fi
  sudo systemctl stop "$unit.path" "$unit.service" "$unit_lifecycle.path" "$unit_lifecycle.service" >/dev/null 2>&1 || true
  sudo systemctl reset-failed "$unit.service" >/dev/null 2>&1 || true
  sudo systemctl disable --runtime "$unit.path" "$unit.service" "$unit_lifecycle.path" "$unit_lifecycle.service" >/dev/null 2>&1 || true
  sudo systemctl daemon-reload >/dev/null 2>&1 || true
  [[ "$fixture_root" =~ ^/var/lib/ocw-isolated-native\.[a-zA-Z0-9]+$ ]] && sudo rm -rf -- "$fixture_root"
  if test "$witness_created" = 1; then sudo userdel "$witness" >/dev/null 2>&1 || true; fi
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
if [[ "$scenario" == witness* || "$scenario" == controller-canary ]]; then
  sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin -G "$runner" "$witness"
  witness_created=1
  sudo install -d -o "$witness" -g "$witness" -m 0700 "$fixture_root/witness"
  sudo install -d -o root -g root -m 0755 "$fixture_root/operator"
  sudo install -d -o "$witness" -g "$controller" -m 2750 "$fixture_root/receiver"
  witness_uid="$(id -u "$witness")"
fi
host_net_ns="$(stat -Lc '%i' /proc/self/ns/net)"
sudo chmod 0755 "$fixture_root"
sudo install -d -o "$controller" -g "$runner" -m 2750 "$fixture_root/input"
sudo install -d -o "$runner" -g "$controller" -m 2750 "$fixture_root/output"
sudo install -d -o "$controller" -g "$controller" -m 0700 "$fixture_root/control"
printf '%s' controller-ok >"$stage/health"
sudo install -o "$controller" -g "$controller" -m 0600 "$stage/health" "$fixture_root/control/health"
# No worktree state, Git metadata, env, or credentials in the reviewed source copy.
mkdir "$stage/worker-code"
git archive --format=tar HEAD | tar -xf - -C "$stage/worker-code"
sudo cp -a --no-preserve=ownership "$stage/worker-code" "$fixture_root/"
sudo chmod -R a-w "$fixture_root/worker-code"
cat >"$stage/$unit.service" <<UNIT
[Unit]
Description=OCW fixed-command actual runner UID fixture

[Service]
Type=oneshot
User=$runner
Group=$runner
ExecStart=$node_bin $fixture_root/worker-code/test/isolated-runner-native-fixture.mjs runner $fixture_root $controller_uid $runner_uid $host_net_ns
UMask=0077
NoNewPrivileges=yes
PrivateUsers=yes
PrivateNetwork=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
InaccessiblePaths=$fixture_root/control
ReadWritePaths=$fixture_root/output
MemoryMax=384M
TasksMax=64
TimeoutStartSec=70s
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
if [[ "$scenario" == witness* || "$scenario" == controller-canary ]]; then
  sed "/^ExecStart=/s/$/ $scenario/" "$stage/$unit.service" > "$stage/$unit_lifecycle.service"
  printf '%s\n' 'RemainAfterExit=yes' 'ProtectControlGroups=yes' 'KillMode=control-group' >>"$stage/$unit_lifecycle.service"
else
  sed '/^ExecStart=/s/$/ lifecycle/' "$stage/$unit.service" > "$stage/$unit_lifecycle.service"
fi
sed "s@input/request.json@input/lifecycle.json@; s@Unit=$unit.service@Unit=$unit_lifecycle.service@" "$stage/$unit.path" > "$stage/$unit_lifecycle.path"
sudo install -o root -g root -m 0644 "$stage/$unit_lifecycle.service" "$stage/$unit_lifecycle.path" "$fixture_root/"
sudo install -o root -g root -m 0644 "$stage/$unit.service" "$stage/$unit.path" "$fixture_root/"
sudo systemd-analyze verify "$fixture_root/$unit.path" "$fixture_root/$unit.service" "$fixture_root/$unit_lifecycle.path" "$fixture_root/$unit_lifecycle.service"
sudo systemctl link --runtime "$fixture_root/$unit.path" "$fixture_root/$unit.service" "$fixture_root/$unit_lifecycle.path" "$fixture_root/$unit_lifecycle.service"
sudo systemctl daemon-reload
sudo systemctl start "$unit.path"
run_controller() {
  sudo -u "$controller" -- "$node_bin" "$fixture_root/worker-code/test/isolated-runner-native-fixture.mjs" "$1" "$fixture_root" "${@:2}"
}
wait_receipt() {
  local id=$1
  for i in {1..300}; do
    if run_controller receipt "$id" "$runner_uid" >/dev/null 2>&1 &&
       test "$(systemctl show -p ActiveState --value "$unit.service")" = inactive &&
       test "$(systemctl show -p Result --value "$unit.service")" = success; then return; fi
    if test "$(systemctl show -p ActiveState --value "$unit.service")" = failed; then break; fi
    sleep .2
  done
  run_controller receipt "$id" "$runner_uid" || true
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
for i in {1..300}; do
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
test "$(systemctl show -p TasksMax --value "$unit.service")" = 64
run_witness() {
  sudo -u "$witness" -- "$node_bin" "$fixture_root/worker-code/test/isolated-terminal-witness-fixture.mjs"     "$1" "$fixture_root" "$controller_uid" "$runner_uid"
}
if [[ "$scenario" == witness* || "$scenario" == controller-canary ]]; then
  expires_at=$((($(date +%s)+100)*1000))
  if test "$scenario" = controller-canary; then
    if test -n "$ordered"; then
      test "$(git -C "$OCW_NATIVE_PACK_REPO" rev-parse HEAD)" = 711e620f73e96515d805c2a454cf2f553c469bf3
      mkdir "$stage/pack-code"
      git -C "$OCW_NATIVE_PACK_REPO" archive --format=tar HEAD pack-server | tar -xf - -C "$stage/pack-code"
      sudo cp -a --no-preserve=ownership "$stage/pack-code" "$fixture_root/"
      sudo chmod -R a-w "$fixture_root/pack-code"
      # Pack listens only on loopback in a fresh network namespace, with no external interfaces.
      sudo unshare --net -- /bin/bash -c '
        set -euo pipefail
        test "$(ip -o link show | wc -l)" = 1
        ip link set lo up
        cd "$2"
        exec sudo -u "$1" -- env -i PATH=/usr/bin:/bin \
          OCW_NATIVE_ROOT="$2" OCW_NATIVE_ORDER="$3" \
          OCW_PACK_DEV_MODULE="$2/pack-code/pack-server/lib/dev.mjs" \
          "$4" --test "$2/worker-code/test/isolated-ordered-pack-fixture.mjs"
      ' _ "$controller" "$fixture_root" "$ordered" "$node_bin" >"$stage/ordered.log" 2>&1 &
      ordered_pid=$!
      for i in {1..100}; do
        if sudo test -e "$fixture_root/control/ordered-ready"; then break; fi
        if ! kill -0 "$ordered_pid" 2>/dev/null; then break; fi
        sleep .1
      done
      if ! sudo test -e "$fixture_root/control/ordered-ready"; then cat "$stage/ordered.log"; exit 1; fi
    fi
    jq -nc --arg id "$last" --argjson expiresAt "$expires_at" '{version:1,id:$id,project:"fixture-site",devId:71002,generation:2,attempt:1,expiresAt:$expiresAt}' >"$stage/admission.json"
    sudo install -o root -g root -m 0644 "$stage/admission.json" "$fixture_root/operator/admission.json"
    run_canary() {
      sudo -u "$controller" -- "$node_bin" "$fixture_root/worker-code/test/isolated-controller-canary-fixture.mjs"         "$fixture_root" "$runner_uid" "$witness_uid" "$1"
    }
    run_effect() {
      sudo -u "$witness" -- "$node_bin" "$fixture_root/worker-code/test/isolated-controller-effect-receiver.mjs"         "$1" "$fixture_root" "$controller_uid" "$runner_uid"
    }
    start_receiver() {
      : >"$stage/receiver.log"
      run_effect serve >"$stage/receiver.log" &
      receiver_pid=$!
      for i in {1..30}; do
        if test "$(head -1 "$stage/receiver.log")" = ready; then return; fi
        sleep .2
      done
      cat "$stage/receiver.log"
      return 1
    }
    start_receiver
    run_canary submitted
    run_canary held-no-witness
  else
    run_controller lifecycle-control "$runner_uid" "$expires_at" submit
  fi
  # Only the disposable CI operator starts the exact fixed unit, never the witness or controller.
  sudo systemctl start --no-block "$unit_lifecycle.service"
  binding=""
  for i in {1..30}; do
    if binding="$(run_witness start 2>/dev/null)"; then break; fi
    sleep .2
  done
  if test -z "$binding"; then
    run_witness start
    exit 1
  fi
  if test -n "$ordered"; then
    printf '%s' "$binding" >"$stage/ordered-launch.json"
    sudo install -o root -g root -m 0644 "$stage/ordered-launch.json" "$fixture_root/operator/ordered-launch.pending"
    sudo mv -T -- "$fixture_root/operator/ordered-launch.pending" "$fixture_root/operator/ordered-launch.json"
  fi
  test "$(run_witness terminal | jq -r .phase)" = held-no-definitive-exit
  printf '%s' release >"$stage/release"
  sudo install -o root -g root -m 0644 "$stage/release" "$fixture_root/operator/release"
  for i in {1..300}; do
    state="$(systemctl show -p SubState --value "$unit_lifecycle.service")"
    if [[ "$state" == exited || "$state" == failed ]]; then break; fi
    sleep .2
  done
  expected=definitive-process-failure
  if [[ "$scenario" == witness || "$scenario" == controller-canary ]]; then
    test "$state" = exited
    test "$(run_witness terminal | jq -r .phase)" = held-no-trusted-effect
    sudo "$node_bin" "$fixture_root/worker-code/test/isolated-terminal-witness-effect.mjs" "$fixture_root" "$runner_uid" "$binding"
    expected=verified-synthetic-effect
  else
    test "$state" = failed
    test ! -e "$fixture_root/operator/effect.json"
  fi
  finalized="$(run_witness terminal)"
  test "$(jq -r .phase <<<"$finalized")" = "$expected"
  test "$(run_witness readback)" = "$finalized"
  if test "$scenario" = controller-canary; then
    printf '%s' "$finalized" >"$stage/observation.json"
    sudo install -o root -g root -m 0644 "$stage/observation.json" "$fixture_root/operator/observation.pending"
    sudo mv -T -- "$fixture_root/operator/observation.pending" "$fixture_root/operator/observation.json"
    run_canary held-receiver-unknown
    wait "$receiver_pid"
    test "$(grep -c committed-once "$stage/receiver.log")" = 1
    effect="$(run_effect inspect)"
    test "$(jq -r .count <<<"$effect")" = 1
    start_receiver
    # Fresh controller process and fresh receiver, same immutable state.
    delivered="$(run_canary verified-canary)"
    wait "$receiver_pid"
    test "$(jq -c .receipt <<<"$delivered")" = "$(jq -c .receipt <<<"$effect")"
    test "$(jq -r .count <<<"$(run_effect inspect)")" = 1
    test "$(sudo journalctl -u "$unit_lifecycle.service" -o cat --no-pager | grep -c 'verified actual fixture lifecycle dispatch')" = 1
    if test -n "$ordered"; then
      printf '%s' "$delivered" >"$stage/ordered-effect.json"
      sudo install -o root -g root -m 0644 "$stage/ordered-effect.json" "$fixture_root/operator/ordered-effect.pending"
      sudo mv -T -- "$fixture_root/operator/ordered-effect.pending" "$fixture_root/operator/ordered-effect.json"
      if ! wait "$ordered_pid"; then cat "$stage/ordered.log"; exit 1; fi
      ordered_pid=""
      cat "$stage/ordered.log"
    fi
    printf '%s\n' '{"actualWorkerTick":true,"fixedEnrollment":true,"independentWitness":true,"lostReply":true,"freshControllerAndReceiver":true,"stableReceipt":true,"launches":1,"effects":1,"legacyFallback":false}'
    exit 0
  fi
  sudo systemctl restart "$unit_lifecycle.service" || test "$scenario" = witness-failure
  test "$(run_witness terminal | jq -r .phase)" = held-invocation
  test "$(run_witness readback)" = "$finalized"
  printf '{"independentHostWitness":true,"phase":"%s","activeHeld":true,"newInvocationHeld":true,"readback":true}\n' "$expected"
  exit 0
fi
expires_at=$((($(date +%s)+100)*1000))
if test "$scenario" = pre-cancel; then
  # First admission and cancellation are committed before the independent actor wakes.
  run_controller lifecycle-control "$runner_uid" "$expires_at" submit-cancel
  sudo systemctl start "$unit_lifecycle.service"
  receipt=receipt-cancel
  expected_dispatches=0
else
  sudo systemctl start "$unit_lifecycle.path"
  run_controller lifecycle-control "$runner_uid" "$expires_at" submit
  receipt=receipt
  expected_dispatches=1
fi
for i in {1..300}; do
  if sudo test -e "$fixture_root/output/$last.result" &&
     test "$(systemctl show -p ActiveState --value "$unit_lifecycle.service")" = inactive; then break; fi
  if test "$(systemctl show -p ActiveState --value "$unit_lifecycle.service")" = failed; then
    sudo journalctl -u "$unit_lifecycle.service" -n 25 --no-pager; exit 1
  fi
  sleep .2
done
run_controller lifecycle-control "$runner_uid" "$expires_at" "$receipt"
sudo systemctl restart "$unit_lifecycle.service"
run_controller lifecycle-control "$runner_uid" "$expires_at" "$receipt"
journal="$(sudo journalctl -u "$unit_lifecycle.service" -o cat --no-pager)"
test "$(printf '%s\n' "$journal" | grep -c 'verified actual fixture lifecycle dispatch' || true)" = "$expected_dispatches"
if test "$scenario" = dispatch; then systemctl is-active --quiet "$unit_lifecycle.path"; fi
printf '{"nativeSystemd":true,"distinctHostUid":true,"fixedActualRunner":true,"boundRunnerProof":true,"typedHandoff":true,"rejectedCommand":true,"restartRecovered":true,"controllerAndManagerHealthy":true,"sandbox":true,"durableLifecycle":true,"lifecycleScenario":"%s","exactDispatchesAcrossRestart":%s}\n' "$scenario" "$expected_dispatches"
