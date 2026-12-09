#!/usr/bin/env bash
# Запуск тестового изолированного OpenCode Worker в Docker-контейнере.
# Изоляция: отдельный порт (8791), отдельный сокет, отдельный каталог состояния,
# не трогает рабочую службу ocw и не пересекается с очередью master.
#
# Требует доступа к Docker (группа docker или sudo). Если недоступен — скрипт
# только подготовит артефакты и укажет на необходимость админ-установки.
#
#   ./run-test-worker.sh build      # собрать образ
#   ./run-test-worker.sh start      # запустить контейнер
#   ./run-test-worker.sh stop       # остановить и удалить контейнер
#   ./run-test-worker.sh status     # состояние контейнера
#   ./run-test-worker.sh shell      # шелл внутри контейнера
#
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)
IMAGE_NAME="ocw-test-worker"
CONTAINER_NAME="ocw-test-worker-603"
TEST_PORT=8791
TEST_ROOT="/tmp/ocw-test-worker-root"
OCW_USER="ocworker"
OCW_HOME="/home/ocworker"

log() { printf '[ocw-test-worker] %s\n' "$*" >&2; }
fail() { log "Ошибка: $*"; exit 1; }

docker_available() {
  docker info >/dev/null 2>&1
}

cmd_build() {
  if ! docker_available; then
    log "Docker недоступен для текущего пользователя (нужен socket /var/run/docker.sock или sudo)."
    log "Образ не собран. Dockerfile.test готов к сборке администратором:"
    log "  docker build -t $IMAGE_NAME -f $SCRIPT_DIR/Dockerfile.test $SCRIPT_DIR/.."
    exit 0
  fi
  log "Собираю образ $IMAGE_NAME..."
  docker build -t "$IMAGE_NAME" -f "$SCRIPT_DIR/Dockerfile.test" "$SCRIPT_DIR/.."
  log "Образ собран: $IMAGE_NAME"
}

cmd_start() {
  if ! docker_available; then
    fail "Docker недоступен: нельзя запустить тестовый контейнер без доступа к Docker API."
  fi
  cmd_stop 2>/dev/null || true
  mkdir -p "$TEST_ROOT"
  log "Запускаю тестовый контейнер $CONTAINER_NAME на порту $TEST_PORT..."
  docker run -d \
    --name "$CONTAINER_NAME" \
    --pids-limit 512 \
    --memory 2g \
    --cpus 1.0 \
    --network none \
    -p "127.0.0.1:$TEST_PORT:8791" \
    -v "$TEST_ROOT:$OCW_HOME/.local/state/opencode-worker:rw" \
    "$IMAGE_NAME" \
    node serve.mjs "$OCW_HOME/.config/ocw/config.json" \
    || fail "Не удалось запустить контейнер $CONTAINER_NAME"
  log "Контейнер запущен. API: http://127.0.0.1:$TEST_PORT/status"
  log "Проверка: curl -s http://127.0.0.1:$TEST_PORT/status"
}

cmd_stop() {
  if docker_available; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  log "Контейнер $CONTAINER_NAME остановлен (если был запущен)."
}

cmd_status() {
  if ! docker_available; then
    log "Docker недоступен."
    return 0
  fi
  docker ps -a --filter "name=$CONTAINER_NAME" --format '{{.Names}}  {{.Status}}  {{.Ports}}' 2>/dev/null || true
}

cmd_shell() {
  if ! docker_available; then
    fail "Docker недоступен: нельзя открыть шелл в контейнере."
  fi
  docker exec -it "$CONTAINER_NAME" bash 2>/dev/null || \
  docker start -ai "$CONTAINER_NAME" 2>/dev/null || \
  fail "Контейнер $CONTAINER_NAME не запущен или недоступен."
}

case "${1:-}" in
  build) cmd_build ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  shell) cmd_shell ;;
  *)
    cat <<EOF
Использование: $0 {build|start|stop|status|shell}
  build   — собрать Docker-образ тестового воркера (Dockerfile.test)
  start   — запустить изолированный контейнер воркера (порт $TEST_PORT)
  stop    — остановить и удалить тестовый контейнер
  status  — состояние контейнера
  shell   — шелл внутри запущенного контейнера
EOF
    exit 1 ;;
esac
