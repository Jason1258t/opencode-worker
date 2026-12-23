#!/usr/bin/env bash
# Установка независимого worker из репозитория opencode-worker; чужие службы и диски не меняются.
set -euo pipefail
if [[ $(id -u) != 0 ]]; then echo 'Запустите через sudo bash install.sh' >&2; exit 1; fi

REPO_URL="${OCW_WORKER_REPO:-${REPO_URL:-https://github.com/Jason1258t/opencode-worker.git}}"

worker_user=ocworker
worker_root=/var/lib/ocworker
worker_home=$worker_root/agent
worker_code=/opt/opencode-worker
install -d -m 755 "$worker_root"
if ! id "$worker_user" >/dev/null 2>&1; then
  useradd --create-home --home-dir "$worker_home" --shell /bin/bash "$worker_user"
fi
worker_uid=$(id -u "$worker_user")

# Клонируем репозиторий opencode-worker и берём код из его корня.
install -d -m 755 "$worker_code"
WORKER_CLONE="$(mktemp -d /tmp/ocw-install-clone.XXXXXX)"
git clone -q "$REPO_URL" "$WORKER_CLONE/repo"
cp "$WORKER_CLONE/repo/"*.mjs "$worker_code/"
if [[ -f "$WORKER_CLONE/repo/copy-runtime-domains.sh" ]]; then
  bash "$WORKER_CLONE/repo/copy-runtime-domains.sh" "$WORKER_CLONE/repo" "$worker_code"
  install -m 644 "$WORKER_CLONE/repo/copy-runtime-domains.sh" "$worker_code/"
elif { [[ -d "$WORKER_CLONE/repo/src" ]] && [[ -n $(find "$WORKER_CLONE/repo/src" -type f -name '*.mjs' -print -quit) ]]; } ||
    grep -qF './src/' "$WORKER_CLONE/repo/"*.mjs; then
  echo 'Релиз зависит от runtime src без проверенного копирования' >&2
  exit 78
fi
cp "$WORKER_CLONE/repo/update.sh" "$WORKER_CLONE/repo/setup-tools.sh" "$WORKER_CLONE/repo/self-update.sh" "$WORKER_CLONE/repo/updater-install.sh" "$worker_code/"
chmod 755 "$worker_code/update.sh" "$worker_code/setup-tools.sh" "$worker_code/self-update.sh" "$worker_code/updater-install.sh"
cp "$WORKER_CLONE/repo/README.md" "$worker_code/README.md"
cp "$WORKER_CLONE/repo/config.example.json" "$WORKER_CLONE/repo/package.json" "$worker_code/"
cp "$WORKER_CLONE/repo/protected-paths.json" "$WORKER_CLONE/repo/tools.json" "$WORKER_CLONE/repo/tools.example.json" "$worker_code/"
# Установка базовых утилит из настроенных репозиториев (требует root).
bash "$worker_code/setup-tools.sh" --install
if [[ -f "$WORKER_CLONE/repo/REVISION" ]]; then
  cp "$WORKER_CLONE/repo/REVISION" "$worker_code/REVISION"
else
  git -C "$WORKER_CLONE/repo" rev-parse HEAD > "$worker_code/REVISION" 2>/dev/null || \
    /usr/bin/node -e "const p=require('$worker_code/package.json');process.stdout.write(p.version+'\n')" > "$worker_code/REVISION"
fi
rm -rf "$WORKER_CLONE"

install -d -o "$worker_user" -g "$worker_user" -m 700 "$worker_root/control" "$worker_root/projects" "$worker_home"
install -d -o "$worker_user" -g "$worker_user" -m 700 "$worker_home/.config" "$worker_home/.local" \
  "$worker_home/.local/share" "$worker_home/.local/state" "$worker_home/.cache"
install -d -o "$worker_user" -g "$worker_user" -m 700 "$worker_home/.config/ocw" "$worker_home/.config/opencode" \
  "$worker_home/.local/share/opencode" "$worker_home/.config/tfc" "$worker_home/.ssh"
# Дерево пользователя получает io без изменения служб Minecraft и их конфигов.
install -d -m 755 "/etc/systemd/system/user@${worker_uid}.service.d" "/etc/systemd/system/user-${worker_uid}.slice.d"
printf '[Service]\nDelegate=cpu io memory pids\n' > "/etc/systemd/system/user@${worker_uid}.service.d/ocw.conf"
printf '[Slice]\nIOAccounting=yes\n' > "/etc/systemd/system/user-${worker_uid}.slice.d/ocw.conf"
systemctl daemon-reload
loginctl enable-linger "$worker_user"
systemctl start "user@${worker_uid}.service"
# Закреплённая версия, совместимая с проектным opencode.json.
if [[ ! -x /opt/ocw-tools/bin/opencode ]] || ! /opt/ocw-tools/bin/opencode --version | grep -q '2.1.4'; then
  npm install --prefix /opt/ocw-tools --global @opencode/cli@2.1.4 firebase-tools@15.37.0
fi
cat > /usr/local/bin/ocw <<'WRAPPER'
#!/bin/sh
exec /usr/bin/node /opt/opencode-worker/ocw.mjs "$@"
WRAPPER
chmod 755 /usr/local/bin/ocw
as_worker() { runuser -u "$worker_user" -- env HOME="$worker_home" XDG_RUNTIME_DIR="/run/user/$worker_uid" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$worker_uid/bus" PATH="/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin" "$@"; }
# Конфиг воркера: проекты и pullProject заполняются владельцем в config.example.json, примеры — без жёстких путей.
if [[ ! -f "$worker_home/.config/tfc/worker.env" ]]; then
  install -o "$worker_user" -g "$worker_user" -m 600 /dev/null "$worker_home/.config/tfc/worker.env"
fi
if [[ ! -f "$worker_home/.config/ocw/config.json" ]]; then
  /usr/bin/node --input-type=module - "$worker_home" "$worker_root" <<'JS'
import fs from 'node:fs'; import {randomBytes} from 'node:crypto';
const [home,root]=process.argv.slice(2);
const token=randomBytes(32).toString('hex');
fs.writeFileSync(home+'/.config/ocw/config.json',JSON.stringify({token,stateDir:root+'/control',agentHome:home,
 environmentFile:home+'/.config/tfc/worker.env',opencode:'/opt/ocw-tools/bin/opencode',
 model:'',modelSource:'auto',projects:{},pullProject:'',hostContext:''},null,2),{mode:0o600});
fs.writeFileSync(home+'/.config/ocw/client.json',JSON.stringify({url:'http://127.0.0.1:8790',token,project:''},null,2),{mode:0o600});
JS
  chown "$worker_user:$worker_user" "$worker_home/.config/ocw/"*.json
fi
# Ключ вводит владелец через opencode auth login nvidia.
if [[ ! -f "$worker_home/.config/opencode/opencode.json" ]]; then
  cat > "$worker_home/.config/opencode/opencode.json" <<'JSON'
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "nvidia": {
      "package": "@opencode/ai/providers/openai-compatible",
      "env": ["NVIDIA_API_KEY"],
      "name": "NVIDIA",
      "settings": { "baseURL": "https://integrate.api.nvidia.com/v1" },
      "models": {
        "minimaxai/minimax-m3.1-flash": { "name": "minimaxai/minimax-m3.1-flash" },
        "moonshotai/kimi-k3.1-pro": { "name": "moonshotai/kimi-k3.1-pro" },
        "nvidia/nemotron-3-ultra-550b-a55b": { "name": "nvidia/nemotron-3-ultra-550b-a55b" },
        "mistralai/mistral-large-4-1t-a52b": { "name": "mistralai/mistral-large-4-1t-a52b" }
      }
    }
  }
}
JSON
  chown "$worker_user:$worker_user" "$worker_home/.config/opencode/opencode.json"
  chmod 600 "$worker_home/.config/opencode/opencode.json"
fi
install -d -o "$worker_user" -g "$worker_user" -m 755 "$worker_home/.config/systemd/user"
cat > "$worker_home/.config/systemd/user/ocw.service" <<UNIT
[Unit]
Description=OpenCode Worker: очередь и управление ресурсами
After=network-online.target
[Service]
Type=simple
Environment=HOME=$worker_home
Environment=PATH=/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node $worker_code/serve.mjs $worker_home/.config/ocw/config.json
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
UMask=0077
MemoryHigh=384M
MemoryMax=512M
CPUQuota=50%
IOWeight=10
IOReadBandwidthMax=/dev/sda 20M
IOWriteBandwidthMax=/dev/sda 10M
[Install]
WantedBy=default.target
UNIT
chown "$worker_user:$worker_user" "$worker_home/.config/systemd/user/ocw.service"
as_worker systemctl --user daemon-reload
as_worker systemctl --user enable --now ocw.service
# Root-служба находится вне пользовательского ocw.service и переживает его перезапуск.
# Код службы обновления скопирован в $worker_code строкой 23.
bash "$worker_code/updater-install.sh"
# Клиент владельца: ключ очереди недоступен агенту через sandbox исполнения.
install -d -o master -g master -m 700 /home/master/.config/ocw
install -o master -g master -m 600 "$worker_home/.config/ocw/client.json" /home/master/.config/ocw/client.json
printf 'Установлено. Очередь: ocw status. Пользователь: %s (%s).\n' "$worker_user" "$worker_uid"
printf 'Модель выбирается по каталогу NVIDIA после ввода ключа: ocw model — состояние, ocw model --check — обновить.\n'
