#!/usr/bin/env bash
# Базовые утилиты разработки из настроенных репозиториев Ubuntu, без обновления системы.
# Дополнительные пакеты — из конфигурации: tools.json рядом со скриптом или файл из
# переменной OCW_TOOLS_CONFIG. Формат: {"packages": ["htop", {"package": "fd-find", "command": "fdfind"}]}.
# Установка идемпотентна: пакет пропускается, если его команда уже есть в PATH.
# --check только отчитывается и ничего не устанавливает.
set -euo pipefail
mode=${1:---check}
case "$mode" in --check|--install) ;; *) echo 'Использование: setup-tools.sh [--check|--install]' >&2; exit 2 ;; esac
# Одна строка — пакет и команды, которые нужны агенту.
packages=()
while read -r package commands; do
  for command in $commands; do
    if ! command -v "$command" >/dev/null 2>&1; then
      packages+=("$package")
      break
    fi
  done
done <<'PACKAGES'
git git
openssh-client ssh
curl curl
wget wget
unzip unzip
zip zip
tar tar
gzip gzip
bzip2 bzip2
xz-utils xz
zstd zstd
7zip 7z
ripgrep rg
jq jq
patch patch
diffutils diff
file file
rsync rsync
coreutils timeout
util-linux flock
build-essential gcc g++ make
pkg-config pkg-config
python3 python3
python3-pip pip3
shellcheck shellcheck
PACKAGES
# У python3-venv нет стабильного имени команды; проверяем модули.
if ! python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then packages+=(python3-venv); fi
if [[ ! -s /etc/ssl/certs/ca-certificates.crt ]]; then packages+=(ca-certificates); fi
# Дополнительные пакеты из конфигурации (необязательно). Парсит node (он нужен самому воркеру).
tools_config=${OCW_TOOLS_CONFIG:-"$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/tools.json"}
if [[ -f "$tools_config" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "Нет node для разбора $tools_config; дополнительные пакеты пропущены" >&2
    exit 2
  fi
  # Печатает по строке "пакет команда"; ошибки конфигурации — код 3.
  if ! extra=$(node -e '
const fs = require("fs");
let cfg;
try { cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) {
  console.error(`Не удалось разобрать ${process.argv[1]}: ${e.message}`); process.exit(3);
}
const list = cfg.packages ?? [];
if (!Array.isArray(list)) { console.error("tools.json: packages должен быть массивом"); process.exit(3); }
for (const [i, entry] of list.entries()) {
  const item = typeof entry === "string" ? { package: entry } : entry;
  if (!item || typeof item.package !== "string" || !/^[A-Za-z0-9][A-Za-z0-9+._-]*$/.test(item.package)) {
    console.error(`tools.json: packages[${i}].package отсутствует или недопустим`); process.exit(3);
  }
  if (item.command !== undefined && !/^[A-Za-z0-9][A-Za-z0-9+._-]*$/.test(item.command)) {
    console.error(`tools.json: packages[${i}].command недопустим`); process.exit(3);
  }
  console.log(`${item.package} ${item.command ?? item.package}`);
}' "$tools_config"); then
    echo "Ошибка в $tools_config (см. выше)" >&2
    exit 2
  fi
  while read -r package command; do
    [[ -z "$package" ]] && continue
    if ! command -v "$command" >/dev/null 2>&1; then packages+=("$package"); fi
  done <<< "$extra"
fi
if [[ ${#packages[@]} == 0 ]]; then echo 'Все утилиты доступны (базовые и из конфигурации).'; exit 0; fi
printf 'Недостающие пакеты: %s\n' "${packages[*]}"
if [[ "$mode" == --check ]]; then exit 1; fi
if [[ $(id -u) != 0 ]]; then echo 'Установку выполняет администратор: sudo bash setup-tools.sh --install' >&2; exit 1; fi
command -v apt-get >/dev/null || { echo 'Нужна Ubuntu с apt-get.' >&2; exit 1; }
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${packages[@]}"
# Проверка после установки обнаруживает ошибки PATH и недоступные команды.
bash "$0" --check
