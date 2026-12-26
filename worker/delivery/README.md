# Приёмка и локальная доставка Forge Spirits

Пакет `forge.local/worker/delivery` и отдельная команда `forge-delivery` работают без демона, Backend и сети. Входом служит один обычный файл до 8 МиБ, например результат `forge-spirits artifact get`. Поле `sha256` обоих ордеров должно совпадать с ожидаемым `packageId` из доверенного отчёта. Для демонстрации ниже хеш вычисляется по известным тестовым данным.

## Проверка с нуля

Из `worker/` в POSIX-среде с Go 1.25+, Git, Python 3 и shasum. Все цели в примере создаются внутри нового временного каталога.

```sh
set -eu
d=$(mktemp -d)
bin="$d/forge-delivery"
go build -o "$bin" ./cmd/forge-delivery
git init -q --bare --template= "$d/remote.git"
mkdir "$d/stage"
printf 'sample\n' > "$d/input"
sha=$(shasum -a 256 "$d/input" | awk '{print $1}')
expiry=$(python3 -c 'from datetime import datetime, timezone, timedelta; print((datetime.now(timezone.utc)+timedelta(hours=1)).isoformat())')
cat > "$d/profile.json" <<JSON
{
  "version": 1, "projectId": "site",
  "reviewer": "qa", "publisher": "ops",
  "steps": [
    {"kind":"branch", "target":"$d/remote.git", "ref":"results/t1"},
    {"kind":"release", "target":"$d/remote.git", "ref":"v1"},
    {"kind":"deploy", "target":"$d/stage"}
  ]
}
JSON
cat > "$d/review.json" <<JSON
{
  "id":"a1", "projectId":"site", "owner":"qa", "expiresAt":"$expiry",
  "taskId":"t1", "attemptId":"run1", "sha256":"$sha"
}
JSON
cat > "$d/order.json" <<JSON
{
  "id":"d1", "projectId":"site", "owner":"ops", "expiresAt":"$expiry",
  "acceptanceId":"a1", "sha256":"$sha", "actions":["branch","release","deploy"]
}
JSON
"$bin" accept -state "$d/state" -profile "$d/profile.json" -actor qa \
  -order "$d/review.json" -package "$d/input" -reason "Checked sample contents"
"$bin" deliver -state "$d/state" -profile "$d/profile.json" -actor ops \
  -order "$d/order.json" -package "$d/input"
"$bin" reconcile -state "$d/state" -profile "$d/profile.json" -actor ops \
  -order "$d/order.json"
"$bin" status -state "$d/state" -project site -acceptance a1
git --git-dir="$d/remote.git" show refs/heads/results/t1:package.bin > "$d/readback"
cmp "$d/input" "$d/readback"
cmp "$d/input" "$d/stage/package.bin"
test "$(git --git-dir="$d/remote.git" rev-parse refs/heads/results/t1)" = \
     "$(git --git-dir="$d/remote.git" rev-parse refs/tags/v1)"
```

Команда `reject` принимает те же параметры, что `accept`, и оставляет решение об отказе с причиной. Для пересмотра нужен новый ордер. Сроки задаются в RFC 3339 с часовым поясом. Идентификаторы начинаются с латинской буквы или цифры, допускают также точку, дефис и подчёркивание, длина до 128 символов. Связь с задачей и попыткой необязательна.

## Допуск и квитанции

- Проверяющий сверяет содержимое и критерии самостоятельно. `Review` проверяет роль, срок и SHA-256 независимой копии файла, связывает вердикт с ордером, версией проверки, временем и отпечатком всего профиля. При несовпадении хеша решение не записывается. Встроенная проверка `sha256-v1` удостоверяет целостность. Она не исполняет код и не оценивает качество.
- Для первой доставки нужны положительное решение, действующие сроки обоих ордеров, точная роль, тот же профиль и полный упорядоченный список действий. Доставка заново вычисляет хеш и передаёт каждому адаптеру копию проверенных байтов. Повтор с изменённым намерением отклоняется. Каждый вид действия встречается один раз, `terminal` может идти только последним.
- `branch` создаёт ветку в существующем доверенном локальном bare-репозитории артефактов. В корневом коммите лежит только `package.bin`. Время и автор фиксированы для воспроизводимости. `release` создаёт лёгкий тег такого же коммита. Адаптер вызывает Git напрямую в получателе, без push, checkout и сетевых URL. Создание через `update-ref` требует отсутствия ссылки. Сверка проверяет тип ссылки, коммит, дерево и SHA-256 прочитанного объекта. Исходная история проекта и изменения рабочей копии не публикуются.
- `deploy` публикует `package.bin` через временный файл и атомарную жёсткую ссылку в существующем локальном каталоге. Чужой файл и символьная ссылка блокируют действие. Используйте отдельный каталог для каждой версии. Запуск приложения и проверка его работоспособности сюда не входят.
- Профиль определяет порядок. Для `pr` и `terminal` есть отдельные квитанции, но встроенных исполнителей нет. При достижении такого шага возвращается `ErrUnsupported`, этот и последующие шаги остаются `pending`. Уже выполненные действия сохраняются. Автоматического завершения карточки нет.
- Для подключения адаптера создайте `delivery.Service{StateDir: dir, Adapters: delivery.LocalAdapters()}` и зарегистрируйте реализацию `Adapter` по виду действия до запуска. `Inspect` возвращает устойчивое подтверждение до 512 байт, пустую строку только при достоверном отсутствии, `ErrConflict` при несовпадении либо ошибку чтения. `Apply` должен соблюдать запрет перезаписи и использовать `OperationID` для дедупликации. Служба принимает только результат независимой сверки. `Record.Receipts` можно передать в новый отчёт `storage/v1`. Существующие отчёты и состояние Worker не изменяются.

## Продвижение исходной ветки

Шаг `merge` с секцией `patch` продвигает существующую ветку доверенного локального bare-репозитория ровно на один коммит. Это применение патча поверх указанного родителя. Получите `baseCommit` из попытки Worker и проверьте его по разрешённой версии проекта. В `patch.files` укажите точный список изменённых путей и SHA-256 ожидаемого содержимого из независимого эталона. Значение `deleted` разрешает удаление конкретного файла. Допускаются до 64 обычных файлов, до 8 МиБ каждый. Смена режима, ссылки, gitlink и добавление исполняемого файла запрещены.

Воспроизводимый пример для тех же переменных `d`, `bin` и `expiry` из первой проверки. Тестовые данные имитируют `result.patch` из Git Contractor.

```sh
set -eu
git init -q --template= -b main "$d/source"
printf 'before\n' > "$d/source/answer.txt"
git -C "$d/source" add answer.txt
git -C "$d/source" -c user.name=Fixture -c user.email=test@invalid commit -qm base
base=$(git -C "$d/source" rev-parse HEAD)
git clone -q --local --bare --no-hardlinks --template= "$d/source" "$d/project.git"
printf 'after\n' > "$d/source/answer.txt"
git -C "$d/source" diff --full-index --no-renames > "$d/result.patch"
expected=$(printf 'after\n' | shasum -a 256 | cut -d' ' -f1)
sha=$(shasum -a 256 "$d/result.patch" | cut -d' ' -f1)
cat > "$d/project.json" <<JSON
{
 "version":1,"projectId":"site","reviewer":"qa","publisher":"ops",
 "patch":{"baseCommit":"$base","files":{"answer.txt":"$expected"}},
 "steps":[{"kind":"merge","target":"$d/project.git","ref":"main"}]
}
JSON
cat > "$d/a2.json" <<JSON
{"id":"a2","projectId":"site","owner":"qa","expiresAt":"$expiry","sha256":"$sha"}
JSON
cat > "$d/d2.json" <<JSON
{"id":"d2","projectId":"site","owner":"ops","expiresAt":"$expiry","sha256":"$sha","acceptanceId":"a2","actions":["merge"]}
JSON
"$bin" accept -state "$d/state" -profile "$d/project.json" -actor qa \
  -order "$d/a2.json" -package "$d/result.patch" -reason "Checked answer.txt"
"$bin" deliver -state "$d/state" -profile "$d/project.json" -actor ops \
  -order "$d/d2.json" -package "$d/result.patch"
test "$(git --git-dir="$d/project.git" rev-parse main^)" = "$base"
test "$(git --git-dir="$d/project.git" show main:answer.txt)" = after
```

Приёмка `git-patch-v1` применяет патч с `git apply --cached` во временном индексе с отдельным хранилищем новых объектов. Она проверяет точный набор путей, типы и содержимое файлов без исполнения кода проекта. В решении сохраняются исходный коммит, дерево и ожидаемый коммит. Доставка пересобирает их в чистом индексе, затем `update-ref --no-deref` проверяет прежний SHA атомарно с продвижением. Расхождение с базой или одобренным результатом блокирует продвижение. В случае проигранной гонки возможны недостижимые Git-объекты. Сверка перечитывает ветку, коммит с родителем и содержимое изменений даже без файла патча. При другом результате она не переписывает ветку. Старый шаг `merge` без `patch` и `ref` остаётся без встроенного исполнителя.

## Восстановление

Журнал JSON на проект защищён `flock`, обновляется через временный файл, sync и rename. Операции одного проекта сериализуются. Перед первой попыткой записи сохраняется `unknown`. Уже совпадающий результат подтверждается без записи. При потере ответа или перезапуске повторный `deliver` сверяет получателя. Если запись всё ещё не видна, состояние остаётся `unknown`. Даже другой ордер на тот же шаг в этом проекте блокируется до сверки. Такое состояние требует решения оператора, автоматической повторной записи нет. Конфликт цели даёт `failed`. Для уже подтверждённого шага расхождение при новой сверке возвращает ошибку, историческая квитанция сохраняется.

`status` показывает локальную запись. `reconcile` проверяет начатые шаги без исходного файла даже после истечения срока, обновляет журнал и останавливается перед первым `pending`. Код 0 при сверке не означает завершения плана. Проверяйте все `receipts[].status`. Для продолжения оставшихся шагов нужен действующий допуск и `deliver`. Коды выхода CLI — 0 успех, 1 прочая ошибка или отсутствующий адаптер, 2 ошибка аргументов или JSON, 4 нет допуска, 5 конфликт или неверный хеш, 6 исход не подтверждён.

Граница доверия — один локальный оператор, закрытый каталог состояния на локальной ФС, доверенные профили, ордера, назначения и Git-конфигурация. Параметр `-actor` указывает роль оператора, не аутентифицирует пользователя. Не давайте подрядчику запись в эти каталоги или возможность запускать CLI от лица оператора. Используйте единое абсолютное имя каждой цели, без алиасов. Не включайте секреты в пути, причину и доказательства. Журнал рассчитан на небольшие проекты, без автоматической очистки и распределённой блокировки. Форматы CLI и ордеров локальные, без изменения общих контрактов.

## Тесты

```sh
go test -count=1 -cover ./delivery ./cmd/forge-delivery
go test -race -count=1 ./delivery ./cmd/forge-delivery
go vet ./delivery ./cmd/forge-delivery
```
