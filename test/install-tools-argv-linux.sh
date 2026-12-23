#!/usr/bin/env bash
# Run only in a fresh, networkless Linux container with the source mounted read-only.
set -euo pipefail
[[ -f /.dockerenv && ${OCW_INSTALL_FIXTURE:-} == networkless-oci && $(id -u) == 0 ]] ||
  { echo 'Requires disposable Linux container'; exit 2; }
src=$(cd "$(dirname "$0")/.." && pwd)
[[ ! -e /opt/opencode-worker && ! -e /var/lib/ocworker && ! -e /usr/local/bin/ocw ]] ||
  { echo 'Not a clean install fixture'; exit 2; }
work=$(mktemp -d)
export FIXTURE_LOG="$work/argv" FIXTURE_LATER="$work/after"
mkdir -p "$work/repo" "$work/bin"
cp "$src/"*.mjs "$src/"*.json "$src/README.md" "$src/update.sh" "$src/self-update.sh" "$src/copy-runtime-domains.sh" "$work/repo/"
bash "$src/copy-runtime-domains.sh" "$src" "$work/repo"
printf 'fixture-revision\n' > "$work/repo/REVISION"
cat > "$work/repo/setup-tools.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s:%s\n' "$#" "${1-}" >> "$FIXTURE_LOG"
[[ $# == 1 && $1 == --install ]] || exit 64
exit "${FIXTURE_SETUP_RC:-0}"
STUB
cat > "$work/repo/updater-install.sh" <<'STUB'
#!/usr/bin/env bash
set -eu
printf 'updater\n' >> "$FIXTURE_LATER"
STUB
git -C "$work/repo" init -q
git -C "$work/repo" add .
git -C "$work/repo" -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -qm fixture
export OCW_WORKER_REPO="$work/repo"
# Stub only external systemd/npm effects. The installer itself runs unchanged.
for name in systemctl loginctl; do
  [[ ! -e /usr/local/bin/$name ]]
  printf '#!/bin/sh\nexit 0\n' > "/usr/local/bin/$name"
  chmod 755 "/usr/local/bin/$name"
done
cat > "$work/bin/npm" <<'STUB'
#!/bin/sh
set -eu
[ "$1" = install ] && [ "$2" = --prefix ] && [ "$3" = /opt/ocw-tools ] || exit 65
mkdir -p /opt/ocw-tools/bin
printf '#!/bin/sh\necho 2.1.4\n' > /opt/ocw-tools/bin/opencode
chmod 755 /opt/ocw-tools/bin/opencode
STUB
chmod 755 "$work/bin/npm"
export PATH="$work/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
if [[ ! -x /usr/bin/node ]]; then ln -s "$(command -v node)" /usr/bin/node; fi
if ! id master >/dev/null 2>&1; then useradd --create-home master; fi
# Start on a clean fixture and prove the nonzero setup result stops all later steps.
rc=0
FIXTURE_SETUP_RC=23 bash "$src/install.sh" >"$work/failed.log" 2>&1 || rc=$?
if [[ $rc != 23 ]]; then cat "$work/failed.log"; echo "expected 23, actual $rc"; exit 1; fi
[[ $(cat "$FIXTURE_LOG") == '1:--install' ]]
[[ ! -e "$FIXTURE_LATER" && ! -e /opt/opencode-worker/REVISION && ! -e /var/lib/ocworker/agent/.config/ocw/config.json ]]
# Complete the fixture installation, then repeat; persistent config must not be replaced.
bash "$src/install.sh" >"$work/first.log" 2>&1 || { cat "$work/first.log"; exit 1; }
[[ $(cat /opt/opencode-worker/REVISION) == fixture-revision ]]
(cd /opt/opencode-worker && /usr/bin/node --input-type=module -e "await import('./ordinary-fixed-unit.mjs');await import('./supervised-review.mjs');await import('./src/app/engineering-delivery.mjs')")
[[ $(cat "$FIXTURE_LATER") == updater ]]
config=/var/lib/ocworker/agent/.config/ocw/config.json
before=$(sha256sum "$config")
bash "$src/install.sh" >"$work/second.log" 2>&1 || { cat "$work/second.log"; exit 1; }
[[ $(sha256sum "$config") == "$before" ]]
[[ $(cat "$FIXTURE_LOG") == $'1:--install\n1:--install\n1:--install' ]]
[[ $(cat "$FIXTURE_LATER") == $'updater\nupdater' ]]
# Independently verify the same actual source invocation works with spaces in the prefix.
line=$(awk '/^bash "\$worker_code\/setup-tools\.sh/{print}' "$src/install.sh")
[[ $(printf '%s\n' "$line" | wc -l) == 1 && -n "$line" ]]
worker_code="$work/path with spaces"
mkdir "$worker_code"
cp "$work/repo/setup-tools.sh" "$worker_code/"
export worker_code
bash -c "set -euo pipefail; $line"
[[ $(tail -n1 "$FIXTURE_LOG") == '1:--install' ]]
printf 'PASS: installer setup failure, clean fixture install, repeated install, exact argv, spaced prefix\n'
