#!/usr/bin/env bash
# Only run as root from a digest-verified, root-owned, freshly extracted archive.
# No worker configuration changes or service restarts. Rollback disables this independent service.
set -Eeuo pipefail
trap 'printf "Screenshot installer rejected step %s\n" "$LINENO" >&2' ERR
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ "$(id -u)" -eq 0 && "$(uname -m)" = x86_64 ]]
mode=${1:-install}
[[ $# -le 1 && ( "$mode" = install || "$mode" = rollback ) ]]
src=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
[[ "$(stat -c '%u' "$src")" = 0 && ! -L "$src" ]]
[[ -f "$src/files.sha256" && ! -L "$src/files.sha256" ]]
release=$(sha256sum "$src/files.sha256" | cut -d' ' -f1)
base=/opt/ocw-screenshot
envdir=/etc/ocw-screenshot
p1=/etc/systemd/system/ocw-screenshot.socket
p2=/etc/systemd/system/ocw-screenshot@.service
units=(ocw-screenshot.socket ocw-screenshot@.service)
for i in 0 1; do
  dest=/etc/systemd/system/${units[$i]}
  if [[ -e "$dest" || -L "$dest" ]]; then
    [[ -f "$dest" && ! -L "$dest" ]] && cmp -s -- "$dest" "$src/screenshot-service/${units[$i]}"
  fi
done
if [[ "$mode" = rollback ]]; then
  [[ -L "$base/current" && "$(readlink "$base/current")" = "releases/$release" ]]
  if [[ "$(systemctl list-units --plain --state=active,activating 'ocw-screenshot@*.service' --no-legend | wc -l)" -ne 0 ]]; then
    printf '%s\n' 'Screenshot service is active; retry rollback after it completes.' >&2
    exit 1
  fi
  systemctl disable --now ocw-screenshot.socket
  printf '%s\n' 'Capture socket disabled. No worker service changed; immutable release retained.'
  exit 0
fi
[[ "$(dpkg-query -W -f='${db:Status-Abbrev} ${Version}' google-chrome-stable)" = 'ii  159.0.8154.112-1' ]]
uid=$(id -u ocworker)
[[ "$uid" -gt 0 && "$(id -gn ocworker)" = ocworker ]]
controller=$(runuser -u ocworker -- env -i PATH="$PATH" XDG_RUNTIME_DIR="/run/user/$uid" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user show ocw.service -p ControlGroup --value)
[[ "$controller" = "/user.slice/user-$uid.slice/user@$uid.service/app.slice/ocw.service" ]]
[[ -r "/sys/fs/cgroup$controller/cgroup.procs" ]]
host_net=$(readlink /proc/self/ns/net)
[[ "$host_net" =~ ^net:\[[0-9]+\]$ ]]
(
  cd -- "$src"
  [[ "$(find . -type l | wc -l)" -eq 0 ]]
  sha256sum --status -c files.sha256
)
# Fail closed on unexpected existing paths; an existing different version needs explicit migration.
for path in "$base" "$base/releases" "$envdir"; do
  if [[ -e "$path" || -L "$path" ]]; then
    [[ -d "$path" && ! -L "$path" && "$(stat -c '%u:%a' "$path")" = 0:755 ]]
  fi
done
if [[ -e "$base/current" || -L "$base/current" ]]; then
  [[ -L "$base/current" && "$(readlink "$base/current")" = "releases/$release" ]]
fi
install -d -m 755 "$base" "$base/releases" "$envdir"
target=$base/releases/$release
if [[ -e "$target" || -L "$target" ]]; then
  [[ -d "$target" && ! -L "$target" && "$(stat -c '%u:%a' "$target")" = 0:755 ]]
  (cd -- "$target" && sha256sum --status -c "$src/files.sha256")
else
  temp=$(mktemp -d "$base/releases/.new.XXXXXX")
  trap 'rm -rf -- "$temp"' EXIT
  while read -r hash file; do
    [[ "$hash" =~ ^[a-f0-9]{64}$ && "$file" =~ ^[A-Za-z0-9._/@-]+$ && "$file" != /* && "$file" != *..* ]]
    install -D -m 644 -- "$src/$file" "$temp/$file"
  done < "$src/files.sha256"
  install -m 644 "$src/files.sha256" "$temp/files.sha256"
  find "$temp" -type d -exec chmod 755 {} +
  (cd -- "$temp"; sha256sum --status -c files.sha256)
  mv -T -- "$temp" "$target"
fi
if [[ ! -L "$base/current" ]]; then ln -s -- "releases/$release" "$base/current"; fi
temp_env=$(mktemp "$envdir/.controller.XXXXXX")
printf 'OCW_CAPTURE_UID=%s\nOCW_CAPTURE_CGROUP=%s\nOCW_PROBE_HOST_NET_NAMESPACE=%s\n' "$uid" "$controller" "$host_net" > "$temp_env"
if [[ -e "$envdir/controller.conf" || -L "$envdir/controller.conf" ]]; then
  if [[ ! -f "$envdir/controller.conf" || -L "$envdir/controller.conf" ]] ||
     ! cmp -s -- "$temp_env" "$envdir/controller.conf"; then
    rm -f -- "$temp_env"
    printf '%s\n' 'Existing controller binding differs; refusing to overwrite.' >&2
    exit 1
  fi
  rm -f -- "$temp_env"
else
  mv -T -- "$temp_env" "$envdir/controller.conf"
fi
install -m 644 "$src/screenshot-service/ocw-screenshot.socket" "$p1"
install -m 644 "$src/screenshot-service/ocw-screenshot@.service" "$p2"
systemd-analyze verify "$p1" "$p2"
systemctl daemon-reload
systemctl enable --now ocw-screenshot.socket
systemctl is-active --quiet ocw-screenshot.socket
[[ -S /run/ocw-screenshot/capture.sock && "$(stat -c '%U:%G:%a' /run/ocw-screenshot/capture.sock)" = root:ocworker:660 ]]
printf '%s\n' 'Trusted screenshot socket active; verify captures via the controller before adding jobs.'
