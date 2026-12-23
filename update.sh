#!/usr/bin/env bash
# Безопасное обновление службы OpenCode Worker с резервной копией и ожиданием API.
#
# Выполняет повторяемую операцию установки общего выпуска:
#   1. паузу новых задач с запоминанием исходного состояния;
#   2. бэкап кода (/opt/opencode-worker) и SQLite (/var/lib/ocworker/control);
#   3. атомарную замену каталога кода (immutable release dir);
#   4. перезапуск только API (user service ocw пользователя ocworker — выполнение
#      агента в отдельном unit не прерывается);
#   5. bounded ожидание готовности API (/status с таймаутом, не мгновенный fetch failed);
#   6. проверку версии (REVISION совпадает с ожидаемым SHA);
#   7. возврат паузы в исходное состояние;
#   8. rollback при любой ошибке (восстановление кода без перезаписи живой SQLite, рестарт,
#      возврат паузы).
#
# Требует root (запись в /opt/opencode-worker). Запускается владельцем установки (sudo)
# или привилегированной службой ocw-updater (задание через сокет — от воркера или владельца,
# без sudo; агент root не получает). Части, доступные без root (пауза,
# ожидание готовности, проверка версии) используют HTTP API, строгая пауза — локальный сокет.
#
#   sudo bash update.sh --revision <полный SHA коммита в main> [--dry-run] [--timeout 60]
#
# Код берется из репозитория opencode-worker (параметр --repo-url или OCW_WORKER_REPO).
set -Eeuo pipefail
shopt -s inherit_errexit
umask 077
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)

CODE_DIR="${CODE_DIR:-/opt/opencode-worker}"
CONTROL_DIR="${CONTROL_DIR:-/var/lib/ocworker/control}"
# Root никогда не пишет служебные файлы в каталог, которым управляет агент.
UPDATE_STATE_DIR="${UPDATE_STATE_DIR:-/var/lib/ocw-updater}"
UPDATER_CODE_DIR="${UPDATER_CODE_DIR:-/opt/ocw-updater}"
WORKER_USER="${WORKER_USER:-ocworker}"
WORKER_HOME="${WORKER_HOME:-/var/lib/ocworker/agent}"
API_URL="${API_URL:-}"
TOKEN_FILE="${TOKEN_FILE:-$WORKER_HOME/.config/ocw/client.json}"
TIMEOUT="${TIMEOUT:-60}"
DRY_RUN=0
REVISION=""
REPO_URL="${OCW_WORKER_REPO:-https://github.com/Jason1258t/opencode-worker.git}"

log() { printf '[ocw-update] %s\n' "$*" >&2; }
fail() { log "Ошибка: $*"; exit 1; }
require_root() { [[ $(id -u) -eq 0 ]] || fail "скрипт требует root (sudo bash update.sh)"; }

# ---------- HTTP API (требует только чтение токена, не root) ----------

api_token() {
  [[ -f "$TOKEN_FILE" ]] || fail "токен API не найден: $TOKEN_FILE"
  node --input-type=module - "$TOKEN_FILE" "$WORKER_HOME" "$SCRIPT_DIR" <<'JS'
import { pathToFileURL } from 'node:url';
try {
  const { readWorkerJson } = await import(pathToFileURL(process.argv[4] + '/worker-files.mjs'));
  const client = readWorkerJson(process.argv[2], 'клиентский файл', process.argv[3]);
  if (typeof client.token !== 'string' || !client.token) throw new Error('Нет токена');
  process.stdout.write(client.token);
} catch {
  console.error('Не удалось безопасно прочитать токен API внутри HOME worker');
  process.exitCode = 1;
}
JS
}

# Адрес API по умолчанию из config.json воркера (host + порт), а не константой loopback.
api_url_from_config() {
  local config_file="$WORKER_HOME/.config/ocw/config.json"
  [[ -f "$config_file" ]] || return 1
  node --input-type=module - "$config_file" <<'JS'
import { readFileSync } from 'node:fs';
let config;
try { config = JSON.parse(readFileSync(process.argv[2], 'utf8')); } catch { process.exit(1); }
const host = typeof config.host === 'string' && config.host ? config.host : '127.0.0.1';
let port = config.port;
if (typeof port === 'string') port = Number(port);
if (!Number.isInteger(port) || port <= 0 || port > 65535) process.exit(1);
process.stdout.write(`http://${host}:${port}`);
JS
}

# Доступен ли API (HTTP 2xx), без прерывания скрипта.
api_up() {
  local code
  code=$(curl -s -o /dev/null -w "%{http_code}" \
    --connect-timeout 3 --max-time 8 \
    -H "Authorization: Bearer $(api_token)" \
    "$API_URL/status" || true)
  [[ "$code" == 2* ]]
}

api_call() {
  # $1 = метод (GET|POST), $2 = путь, остальные — curl-аргументы для тела.
  # Для POST без тела по умолчанию отправляется пустое тело (не читает stdin).
  local method="$1"; shift; local path="$1"; shift
  local token; token="$(api_token)"
  local curl_args=()
  if [[ "$method" == POST && $# -eq 0 ]]; then
    curl_args=(--data-binary '')
  else
    curl_args=("$@")
  fi
  local code body response_file
  response_file="$(mktemp /tmp/ocw-update-body.XXXXXX)"
  code=$(curl -s -o "$response_file" -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -X "$method" "${curl_args[@]}" "$API_URL$path" || true)
  body=$(cat "$response_file" 2>/dev/null || true)
  rm -f "$response_file"
  if [[ "$code" != 2* && "$code" != 3* ]]; then
    fail "API $method $path вернул HTTP $code: $body"
  fi
  printf '%s' "$body"
}

# Безопасное чтение состояния API: не прерывает скрипт при недоступности.
# Всегда возвращает 0; тело выводит только при HTTP 2xx, иначе — пустое.
api_status_safe() {
  local body code response_file
  response_file="$(mktemp /tmp/ocw-update-status.XXXXXX)"
  code=$(curl -s -o "$response_file" -w "%{http_code}" \
    --connect-timeout 5 --max-time 10 \
    -H "Authorization: Bearer $(api_token)" \
    "$API_URL/status" || true)
  body=$(cat "$response_file" 2>/dev/null || true)
  rm -f "$response_file"
  if [[ "$code" == 2* ]]; then
    printf '%s' "$body"
  fi
  return 0
}

api_paused() {
  local body="${1:-}"
  if [[ -z "$body" ]]; then
    body="$(api_status_safe)"
  fi
  [[ -n "$body" ]] || return 2
  node -e 'const p=process.argv[1];try{const v=JSON.parse(p).paused;if(typeof v!=="boolean")process.exit(1);console.log(v?1:0)}catch{process.exit(1)}' "$body" 2>/dev/null || return 2
  return 0
}

api_pause() {
  api_call POST /pause >/dev/null || return 1
  log "пауза новых задач установлена"
}

api_resume() {
  api_call POST /resume >/dev/null || return 1
  log "пауза новых задач снята"
}

# ---------- запуск команд от пользователя worker (без root, для systemd user) ----------

WORKER_UID="$(id -u "$WORKER_USER" 2>/dev/null || true)"
[[ -n "$WORKER_UID" ]] || fail "пользователь $WORKER_USER не найден"

run_as_worker() {
  local cmd=("$@")
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$WORKER_USER" -- env HOME="$WORKER_HOME" \
      XDG_RUNTIME_DIR="/run/user/$WORKER_UID" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$WORKER_UID/bus" \
      PATH="/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin" "${cmd[@]}"
  else
    su -s /bin/sh "$WORKER_USER" -c \
      "HOME='$WORKER_HOME' XDG_RUNTIME_DIR='/run/user/$WORKER_UID' DBUS_SESSION_BUS_ADDRESS='unix:path=/run/user/$WORKER_UID/bus' PATH='/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin' $(printf ' %q' "${cmd[@]}")"
  fi
}

# IPC выполняется от worker. Из ответа не строятся пути, команды или аргументы shell.
acquire_update_pause() {
  local result
  result="$(printf '%s' "$1" | run_as_worker node "$SCRIPT_DIR/update-pause.mjs" "$WORKER_HOME" "$CONTROL_DIR" acquire)" || return 1
  case "$result" in
    legacy)
      if [[ "$PAUSED_BEFORE" == 0 ]]; then
        api_pause || return 1
        PAUSED_SET=1
      fi
      ;;
    preserved) STRICT_PAUSE=1; log "сохранена исходная ручная пауза" ;;
    *)
      [[ "$result" =~ ^[0-9a-f]{32}$ ]] || return 1
      STRICT_PAUSE=1
      PAUSE_OWNER="$result"
      PAUSED_SET=1
      log "локальная пауза обновления подтверждена"
      ;;
  esac
}

restore_update_pause() {
  [[ "$PAUSED_SET" == 1 ]] || return 0
  # При потере ответа не повторяем снятие при откате.
  PAUSED_SET=0
  if [[ "$STRICT_PAUSE" == 0 ]]; then
    api_resume
    return
  fi
  local status_body result
  status_body="$(api_status_safe)" || return 1
  [[ -n "$status_body" ]] || return 1
  result="$(printf '%s\n%s' "$PAUSE_OWNER" "$status_body" | run_as_worker node "$SCRIPT_DIR/update-pause.mjs" "$WORKER_HOME" "$CONTROL_DIR" restore)" || return 1
  [[ "$result" == restored ]] || return 1
  log "снята только собственная пауза обновления"
}

restart_api() {
  log "перезапуск только API (user service ocw пользователя $WORKER_USER)"
  run_as_worker systemctl --user restart ocw.service
  log "сервис ocw перезапущен"
}

# ---------- bounded ожидание готовности API ----------

wait_ready() {
  local deadline=$(( $(date +%s) + TIMEOUT ))
  local last=""
  while [[ $(date +%s) -lt $deadline ]]; do
    if api_up; then
      log "API готов (ожидание $(( $(date +%s) - (deadline - TIMEOUT) )) с из $TIMEOUT с)"
      return 0
    fi
    last="API ещё не отвечает"
    sleep 0.5
  done
  fail "API не готово за $TIMEOUT с ($last); после systemctl start API ещё не слушает — bounded ожидание не помогло, делаем rollback"
}

# ---------- бэкап и откат ----------

BACKUP_DIR=""

backup_state() {
  local stamp; stamp="$(date +%Y%m%d-%H%M%S-%N)"
  BACKUP_DIR="$UPDATE_STATE_DIR/backups/update-$stamp"
  mkdir -p "$BACKUP_DIR"
  log "бэкап в $BACKUP_DIR"
  # Код службы
  if [[ -d "$CODE_DIR" ]]; then
    cp -a "$CODE_DIR" "$BACKUP_DIR/code"
    log "код службы сохранён: $BACKUP_DIR/code"
  fi
  # Согласованный снимок — только для ручного восстановления, не для отката кода.
  backup_database

  log "исходное состояние паузы: $PAUSED_BEFORE"
}

# Онлайн-снимок SQLite учитывает WAL; копирование отдельных db/wal/shm небезопасно.
backup_database() {
  [[ -f "$CONTROL_DIR/queue.db" ]] || return 0
  # SQLite открывает WAL/SHM рядом с базой; чтение идёт с правами worker, не root.
  run_as_worker node --input-type=module - "$CONTROL_DIR/queue.db" > "$BACKUP_DIR/queue.db" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
const file = process.argv[2];
const control = path.dirname(file);
if (fs.realpathSync(control) !== path.resolve(control) || !fs.lstatSync(control).isDirectory() ||
    !fs.lstatSync(file).isFile() || fs.realpathSync(file) !== path.resolve(file))
  throw new Error('База очереди должна быть обычным файлом без ссылок в controlDir');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-db-backup-'));
const destination = path.join(temporary, 'queue.db');
const db = new DatabaseSync(file, { readOnly: true });
try {
  db.exec('PRAGMA busy_timeout=10000');
  db.exec("VACUUM INTO '" + destination.replaceAll("'", "''") + "'");
  process.stdout.write(fs.readFileSync(destination));
} finally { db.close(); fs.rmSync(temporary, { recursive: true, force: true }); }
JS
}

# Живая очередь продолжает получать результаты; откат кода не откатывает её данные.
rollback() {
  if [[ "${UPDATER_MOVED:-0}" == 1 ]]; then
    log "откат кода обновляющего сервиса: $OLD_UPDATER_DIR"
    if [[ -d "$UPDATER_CODE_DIR" ]]; then
      mv "$UPDATER_CODE_DIR" "$UPDATER_CODE_DIR.failed-$(date +%s)-$$" || return 1
    fi
    mv "$OLD_UPDATER_DIR" "$UPDATER_CODE_DIR" || return 1
  fi
  if [[ "${CODE_MOVED:-0}" == 1 ]]; then
    log "откат кода: $OLD_DIR"
    if [[ -d "$CODE_DIR" ]]; then
      mv "$CODE_DIR" "$CODE_DIR.failed-$(date +%s)-$$" || return 1
    fi
    mv "$OLD_DIR" "$CODE_DIR" || return 1
    restart_api || return 1
    wait_ready || return 1
  fi
  restore_update_pause || return 1
  log "откат завершён, живая база очереди сохранена"
}

finish_update() {
  local status=$?
  trap - EXIT ERR INT TERM
  if [[ "$status" != 0 && "${COMMITTED:-0}" != 1 ]]; then
    set +e
    rollback
    if [[ $? != 0 ]]; then log "ОШИБКА ОТКАТА: требуется проверка владельцем; состояние паузы не подтверждено"; fi
  fi
  if [[ -n "${WORK_DIR:-}" ]]; then rm -rf "$WORK_DIR"; fi
  if [[ -n "${UPDATER_STAGING_DIR:-}" && -d "$UPDATER_STAGING_DIR" ]]; then rm -rf "$UPDATER_STAGING_DIR"; fi
  if [[ -n "${STAGING_DIR:-}" && -d "$STAGING_DIR" ]]; then rm -rf "$STAGING_DIR"; fi
  exit "$status"
}

# ---------- подготовка нового кода ----------

prepare_code() {
  local work="$WORK_DIR"
  log "клонирую репозиторий в $work"
  git -C "$work" clone -q "$REPO_URL" repo
  git -C "$work/repo" merge-base --is-ancestor "$REVISION" origin/main
  git -C "$work/repo" checkout --detach -q "$REVISION"
  REVISION="$(git -C "$work/repo" rev-parse HEAD)"
  log "выпуск закреплён: $REVISION"
  # Копируем только код службы из корня клона (как install.sh копирует из корня релиза)
  local staging="$STAGING_DIR"
  cp "$work/repo/"*.mjs "$staging/"
  if [[ -f "$work/repo/copy-runtime-domains.sh" ]]; then
    bash "$work/repo/copy-runtime-domains.sh" "$work/repo" "$staging"
    install -m 644 "$work/repo/copy-runtime-domains.sh" "$staging/"
  elif [[ -d "$work/repo/src" ]] && [[ -n $(find "$work/repo/src" -type f -name '*.mjs' -print -quit) ]]; then
    fail "релиз содержит runtime src без проверенного копирования"
  fi
  cp "$work/repo/update.sh" "$work/repo/setup-tools.sh" "$work/repo/self-update.sh" "$work/repo/updater-install.sh" "$staging/"
  chmod 755 "$staging/update.sh" "$staging/setup-tools.sh" "$staging/self-update.sh" "$staging/updater-install.sh"
  cp "$work/repo/README.md" "$staging/"
  cp "$work/repo/config.example.json" "$work/repo/package.json" "$staging/"
  cp "$work/repo/protected-paths.json" "$work/repo/tools.json" "$work/repo/tools.example.json" "$staging/"
  printf '%s\n' "$REVISION" > "$staging/REVISION"
  chmod -R a+rX,a-w "$staging"
  printf '%s\n' "$staging"
  rm -rf "$work"
}

# ---------- SHA manifest обновления ----------

write_manifest() {
  local manifest_dir="$UPDATE_STATE_DIR/updates"
  mkdir -p "$manifest_dir"
  local file="$manifest_dir/update-$(date +%Y%m%d-%H%M%S-%N).json"
  cat > "$file" <<EOF
{
  "время": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "ревизия": "$REVISION",
  "код": "$CODE_DIR",
  "состояние": "$CONTROL_DIR",
  "паузаБыла": ${PAUSED_BEFORE:-0},
  "результат": "$1",
  "сервер": "$(hostname)"
}
EOF
  chmod 600 "$file"
  log "SHA manifest обновления: $file"
}

# ---------- основной процесс ----------

main() {
  require_root
  [[ $# -gt 0 ]] || fail "нужен --revision <SHA>; --help для справки"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --revision) REVISION="$2"; shift 2 ;;
      --repo-url) REPO_URL="$2"; shift 2 ;;
      --dry-run) DRY_RUN=1; shift ;;
      --timeout) TIMEOUT="$2"; shift 2 ;;
      --code-dir) CODE_DIR="$2"; shift 2 ;;
      --control-dir) CONTROL_DIR="$2"; shift 2 ;;
      --worker-user) WORKER_USER="$2"; WORKER_UID="$(id -u "$WORKER_USER")"; shift 2 ;;
      --worker-home) WORKER_HOME="$2"; TOKEN_FILE="$WORKER_HOME/.config/ocw/client.json"; shift 2 ;;
      --api-url) API_URL="$2"; shift 2 ;;
      --token-file) TOKEN_FILE="$2"; shift 2 ;;
      --help|-h)
        cat <<EOF
Использование: sudo bash $0 --revision <SHA> [--dry-run] [--timeout СЕК] [--repo-url URL]
  --revision SHA   полный SHA коммита выпуска в главной ветке opencode-worker (обязательно)
  --repo-url URL   URL репозитория opencode-worker (по умолчанию OCW_WORKER_REPO или https://github.com/Jason1258t/opencode-worker.git)
  --dry-run        только проверка: репозиторий, SHA, состояние API, без изменений
  --timeout СЕК    таймаут ожидания готовности API (по умолчанию 60)
  --code-dir       каталог кода службы (по умолчанию /opt/opencode-worker)
  --control-dir    каталог состояния SQLite (по умолчанию /var/lib/ocworker/control)
EOF
        exit 0 ;;
      *) fail "неизвестный аргумент: $1" ;;
    esac
  done

  [[ -n "$REVISION" ]] || fail "укажите --revision <полный SHA коммита>"
  [[ "$REVISION" =~ ^[0-9a-f]{40}$ ]] || fail "SHA коммита должен быть 40 шестнадцатеричных символов: $REVISION"
  [[ "$TIMEOUT" =~ ^[0-9]+$ ]] || fail "таймаут должен быть числом секунд: $TIMEOUT"

  # Адрес API: --api-url / окружение, иначе config.json воркера (host + порт).
  if [[ -z "$API_URL" ]]; then
    API_URL="$(api_url_from_config)" || API_URL="http://127.0.0.1:8790"
  fi
  log "API: $API_URL"

  if [[ "$DRY_RUN" == 1 ]]; then
    log "Режим проверки (--dry-run): изменения не вносятся."
    log "Целевая ревизия: $REVISION"
    log "Каталог кода: $CODE_DIR"
    log "Состояние: $CONTROL_DIR"
    log "API: $API_URL (таймаут готовности $TIMEOUT с)"
    if [[ -d "$CODE_DIR" ]]; then
      local installed; installed="$(cat "$CODE_DIR/REVISION" 2>/dev/null || echo '—')"
      log "Установленная версия: $installed"
    else
      log "Каталог кода не найден: $CODE_DIR (первичная установка через install.sh)"
    fi
    if api_up; then
      log "API отвечает; пауза: $(api_paused)"
    else
      log "API не отвечает (возможно, служба не запущена)"
    fi
    log "Проверка пройдена: обновление может быть выполнено без --dry-run."
    exit 0
  fi

  # Один координатор на каталог состояния; fd остаётся открыт до выхода.
  install -d -o root -g root -m 700 "$UPDATE_STATE_DIR"
  exec 9>"$UPDATE_STATE_DIR/update.lock"
  flock -n 9 || fail "другое обновление уже выполняется"
  local status_body; status_body="$(api_status_safe)"
  if [[ -z "$status_body" ]]; then
    fail "API не отвечает по $API_URL: проверьте --api-url / config.json"
  fi
  PAUSED_BEFORE="$(api_paused "$status_body")" || fail "не удалось определить исходную паузу"
  PAUSED_SET=0
  STRICT_PAUSE=0
  PAUSE_OWNER=""
  CODE_MOVED=0
  UPDATER_MOVED=0
  COMMITTED=0
  trap finish_update EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  acquire_update_pause "$status_body" || fail "пауза не подтверждена; снятие запрещено, проверьте состояние вручную"
  backup_state
  WORK_DIR="$(mktemp -d /tmp/ocw-update-code.XXXXXX)"
  # Staging рядом с кодом: перенос остаётся на одной файловой системе.
  STAGING_DIR="$(mktemp -d "$(dirname "$CODE_DIR")/.ocw-update.XXXXXX")"
  local new_dir; new_dir="$(prepare_code)"
  if [[ "$STRICT_PAUSE" == 1 && ! -f "$new_dir/update-pause.mjs" ]]; then
    fail "выпуск не поддерживает локальную паузу обновления; смена кода запрещена"
  fi
  # Статическая проверка дистрибутива (обязательные файлы, синтаксис, защищённые пути) до замены кода.
  node "$new_dir/check-distribution.mjs" "$new_dir" --install-prefix "$CODE_DIR" || fail "дистрибутив $REVISION не прошёл статическую проверку; код не изменён"
  bash "$new_dir/setup-tools.sh" --install
  OLD_DIR="$CODE_DIR.pre-update-$(date +%s)-$$"
  [[ -d "$CODE_DIR" ]] || fail "нет установленного кода: $CODE_DIR"
  mv "$CODE_DIR" "$OLD_DIR"
  CODE_MOVED=1
  mv "$new_dir" "$CODE_DIR"
  chmod -R a-w "$CODE_DIR"
  log "каталог кода заменён: $CODE_DIR (ревизия $REVISION)"

  # Перезапуск только API — агент в отдельном unit продолжает работу
  restart_api

  # Bounded ожидание готовности API
  wait_ready

  # Проверка версии
  local installed; installed="$(cat "$CODE_DIR/REVISION" 2>/dev/null || echo '—')"
  if [[ "$installed" != "$REVISION" ]]; then
    fail "версия после обновления не совпала: $installed вместо $REVISION"
  fi
  log "версия подтверждена: $installed"

  # Новый updater готовится из того же проверенного root-выпуска. Текущий процесс
  # не перезапускаем: он сначала должен сохранить terminal job, потом загрузит новый код.
  if [[ -d "$UPDATER_CODE_DIR" ]]; then
    UPDATER_STAGING_DIR="$(mktemp -d "$(dirname "$UPDATER_CODE_DIR")/.ocw-updater.XXXXXX")"
    bash "$CODE_DIR/updater-install.sh" --stage "$UPDATER_STAGING_DIR"
    OLD_UPDATER_DIR="$UPDATER_CODE_DIR.pre-update-$(date +%s)-$$"
    mv "$UPDATER_CODE_DIR" "$OLD_UPDATER_DIR"
    UPDATER_MOVED=1
    mv "$UPDATER_STAGING_DIR" "$UPDATER_CODE_DIR"
  fi

  restore_update_pause || fail "не удалось подтвердить восстановление паузы; автоматическое снятие запрещено, нужна проверка владельцем"
  write_manifest "успешно"
  COMMITTED=1
  rm -rf "$OLD_DIR"
  if [[ "${UPDATER_MOVED:-0}" == 1 ]]; then rm -rf "$OLD_UPDATER_DIR"; fi
  log "Обновление службы завершено успешно: ревизия $REVISION, API готов, пауза восстановлена."
}

main "$@"
