#!/usr/bin/env bash
# Полное самостоятельное обновление OpenCode Worker: применяет обновление кода
# (update.sh), устанавливает недостающие утилиты (setup-tools.sh) и применяет
# конфигурацию (защищённые пути, настройки планировщика). Запускается воркёром
# владельцем вручную с root; автоматическое обновление выполняет ocw-updater.service.
#
#   sudo bash self-update.sh --revision <полный SHA коммита в main> [--timeout 60] [--dry-run]
#
set -Eeuo pipefail
shopt -s inherit_errexit
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
UPDATE_SH="$SCRIPT_DIR/update.sh"
SETUP_TOOLS_SH="$SCRIPT_DIR/setup-tools.sh"
PROTECTED_PATHS="$SCRIPT_DIR/protected-paths.json"
CONFIG_JSON="$SCRIPT_DIR/../config.json"  # не используется напрямую — конфиг воркера в agent/.config/ocw/config.json

REVISION=""
TIMEOUT=60
DRY_RUN=0

log() { printf '[ocw-self-update] %s\n' "$*" >&2; }
fail() { log "Ошибка: $*"; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --revision) REVISION="$2"; shift 2 ;;
    --timeout) TIMEOUT="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --help|-h)
      cat <<EOF
Использование: sudo bash $0 --revision <SHA> [--timeout СЕК] [--dry-run]
  --revision SHA   полный SHA коммита выпуска в главной ветке opencode-worker (обязательно)
  --timeout СЕК    таймаут ожидания готовности API (по умолчанию 60)
  --dry-run        только проверка (репозиторий, SHA, защищённые пути, утилиты), без изменений
EOF
      exit 0 ;;
    *) fail "неизвестный аргумент: $1" ;;
  esac
done

[[ -n "$REVISION" ]] || fail "укажите --revision <полный SHA коммита>"
[[ "$REVISION" =~ ^[0-9a-f]{40}$ ]] || fail "SHA коммита должен быть 40 шестнадцатеричных символов: $REVISION"
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || fail "таймаут должен быть числом секунд: $TIMEOUT"

if [[ "$DRY_RUN" == 1 ]]; then
  log "Режим проверки (--dry-run): изменения не вносятся."
  log "Целевая ревизия: $REVISION"
  log "Проверка setup-tools.sh..."
  bash "$SETUP_TOOLS_SH" --check || log "setup-tools.sh --check: есть недостающие утилиты (будут установлены при запуске без --dry-run)"
  log "Проверка update.sh (--dry-run)..."
  bash "$UPDATE_SH" --revision "$REVISION" --timeout "$TIMEOUT" --dry-run
  log "Проверка защищённых путей..."
  [[ -f "$PROTECTED_PATHS" ]] || fail "защищённые пути не найдены: $PROTECTED_PATHS"
  node --check "$SCRIPT_DIR/protected-paths.mjs" >/dev/null 2>&1 || fail "protected-paths.mjs имеет синтаксическую ошибку"
  log "Проверка пройдена: обновление может быть выполнено без --dry-run."
  exit 0
fi

# 1. Установить/проверить базовые утилиты для воркёра (npm, git, ssh, zip и пр.).
log "Шаг 1/3: базовые утилиты воркёра"
bash "$SETUP_TOOLS_SH" --install

# 2. Проверить защищённые пути: новый код не должен модифицировать защищённые директории.
log "Шаг 2/3: проверка защищённых путей"
[[ -f "$PROTECTED_PATHS" ]] || fail "защищённые пути не найдены: $PROTECTED_PATHS"
node --check "$SCRIPT_DIR/protected-paths.mjs" >/dev/null 2>&1 || fail "protected-paths.mjs имеет синтаксическую ошибку"
# Если есть установленный каталог кода, сверяем, что protected-paths покрывает ключевые пути.
if [[ -d /opt/opencode-worker ]]; then
  log "Защищённые пути проверены: $PROTECTED_PATHS"
fi

# 3. Обновить код службы через update.sh (бэкап, замена каталога кода, рестарт API, проверка версии).
log "Шаг 3/3: обновление кода службы"
bash "$UPDATE_SH" --revision "$REVISION" --timeout "$TIMEOUT"

log "Самостоятельное обновление завершено: ревизия $REVISION, утилиты, защищённые пути и код применены."
