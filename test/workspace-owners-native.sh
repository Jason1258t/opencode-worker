#!/usr/bin/env bash
# Только новая одноразовая виртуальная машина GitHub Actions, без доступа к рабочему хосту.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
for dir in /var/lib/ocw-workspace-receipts /etc/ocw-direct /var/lib/ocworker /opt/ocw-fixture; do
  sudo mkdir -m 755 "$dir"
done
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends bubblewrap
sudo groupadd ocw-read
base=/opt/ocw-fixture
sudo mkdir -m 755 "$base/test"
sudo install -m 755 "$(command -v node)" "$base/node"
sudo install -m 644 ./*.mjs ./*.json "$base/"
sudo bash ./copy-runtime-domains.sh "$PWD" "$base"
sudo install -m 644 test/workspace-owners-native.mjs "$base/test/"
for role in archive repair read; do
  sudo useradd --system --no-create-home --user-group "fixture-$role"
  sudo install -d -m 700 -o "fixture-$role" "$base/$role"
  if [[ "$role" != read ]]; then
    sudo install -d -o "fixture-$role" -g ocw-read -m 2750 "/var/lib/ocw-workspace-receipts/$role"
  fi
done
sudo usermod -aG ocw-read fixture-read
sudo install -d -m 700 -o fixture-read /var/lib/ocworker/control
node --input-type=module <<'JS' | sudo tee /etc/ocw-direct/weekly.json >/dev/null
const projects=Object.fromEntries(Array.from({length:19},(_,i)=>['demo'+i,{repo:'/opt/ocw-fixture/read/demo'+i}]));
console.log(JSON.stringify({projects,stateDir:'/var/lib/ocworker/control',weeklyWorkspaceAuditJobId:'sch-fixture'}));
JS
for version in 1.0 2.0; do
  printf '#include <stdio.h>\nint main(void){puts("fixture %s");return 0;}\n' "$version" | gcc -x c -static -no-pie -o "$RUNNER_TEMP/fixture" -
  sudo install -m 444 "$RUNNER_TEMP/fixture" "$base/repair/fixture-$version"
done
# Ubuntu ограничивает создание user namespace. Разрешение только отдельному
# unit проверки в одноразовой VM, без изменения глобальных sysctl.
sudo apparmor_parser -a <<'PROFILE'
abi <abi/4.0>,
profile ocw-fixture-probe flags=(unconfined) {
  userns,
}
PROFILE
run_owner() {
  local -a profile=()
  if [[ "$1" == repair ]]; then profile=(-p AppArmorProfile=ocw-fixture-probe); fi
  sudo systemd-run "${profile[@]}" --quiet --wait --pipe --collect -p "User=fixture-$1" -p PrivateNetwork=yes \
    -p NoNewPrivileges=yes -p TasksMax=32 -p CPUQuota=100% -p MemoryMax=512M -p RuntimeMaxSec=90 \
    "$base/node" "$base/test/workspace-owners-native.mjs" "$1" "$base/$1"
}
run_owner archive
sudo -u fixture-archive cat "$base/archive/identity.json" | sudo -u fixture-read tee "$base/read/identity.json" >/dev/null
run_owner repair
run_owner read
