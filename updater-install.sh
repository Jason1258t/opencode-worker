#!/usr/bin/env bash
# Первичная установка root-службы обновления; при --stage только готовит каталог выпуска.
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Запустите через sudo bash updater-install.sh' >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "$0")" && pwd)
updater_code=/opt/ocw-updater
stage_only=0
if [[ $# == 2 && $1 == --stage ]]; then
  updater_code=$2
  stage_only=1
elif [[ $# != 0 ]]; then
  echo 'Использование: sudo bash updater-install.sh' >&2
  exit 1
fi
# Каталог назначения создаёт root; работник не должен иметь возможности подменить путь/файлы.
[[ ! -L "$updater_code" ]] || { echo 'Каталог updater не может быть ссылкой' >&2; exit 1; }
install -d -o root -g root -m 755 "$updater_code"
install -o root -g root -m 644 "$source_dir/"*.mjs "$updater_code/"
bash "$source_dir/copy-runtime-domains.sh" "$source_dir" "$updater_code"
install -o root -g root -m 644 "$source_dir/copy-runtime-domains.sh" "$updater_code/"
install -o root -g root -m 755 "$source_dir/update.sh" "$source_dir/setup-tools.sh" \
  "$source_dir/self-update.sh" "$source_dir/updater-install.sh" "$updater_code/"
install -o root -g root -m 644 "$source_dir/protected-paths.json" "$source_dir/tools.json" \
  "$source_dir/tools.example.json" "$source_dir/config.example.json" "$source_dir/package.json" \
  "$source_dir/README.md" "$updater_code/"
if [[ -f "$source_dir/REVISION" ]]; then
  install -o root -g root -m 644 "$source_dir/REVISION" "$updater_code/REVISION"
else
  git -C "$source_dir" rev-parse HEAD > "$updater_code/REVISION"
fi
[[ "$stage_only" == 1 ]] && exit 0
id ocworker >/dev/null
install -d -o root -g root -m 700 /var/lib/ocw-updater
cat > /etc/systemd/system/ocw-updater.service <<'UNIT'
[Unit]
Description=OpenCode Worker: привилегированное обновление закреплённых выпусков
After=network-online.target
[Service]
Type=simple
User=root
Group=ocworker
Environment=HOME=/root
Environment=PATH=/opt/ocw-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=/opt/ocw-updater
RuntimeDirectory=ocw-updater
RuntimeDirectoryMode=0750
StateDirectory=ocw-updater
StateDirectoryMode=0700
ExecStart=/usr/bin/flock -n /var/lib/ocw-updater/daemon.lock /usr/bin/node /opt/ocw-updater/updater.mjs
Restart=always
RestartSec=2
TimeoutStopSec=30
UMask=0077
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now ocw-updater.service
printf 'Служба обновления установлена: ocw-updater.service, сокет /run/ocw-updater/updater.sock.\n'
