# Forge Spirits Worker · автономный сценарий v1

Worker запускается на Unix с Go 1.25+ без сайта, Backend, модели и облачного аккаунта. Для первого скачивания Go-модулей нужен доступ к прокси Go. Приложение использует соседний [модуль контрактов](../contracts/README.md).

Для запуска доверенного процесса с Git-копией на закреплённом SHA, отдельной проверкой и скачиваемым патчем подключите [Git Contractor](contractor.md). Там же описаны режим системной изоляции и передача переменных окружения внешнему harness.

**После `init` очередь ждёт исполнителя.** Если в профиле указано `modules: []` и переменная `FS_PROJECTS_DIR` не задана, Worker показывает `contractor disabled` в статусе и оставляет задачи в очереди. Проверьте конфигурацию через `forge-spirits config doctor` до запуска.

### Переход со старого локального профиля

Раньше пустой список модулей при работе с SQLite автоматически включал демо. Для реального проекта оставьте демонстрационный модуль выключенным. Настройте Contractor или восстановите путь к каталогу профилей в окружении службы. Сверьте уже закрытые карточки по отчётам. Отметка `DEMO` означает, что Worker проверил только синтетический манифест и не выполнял критерии проекта.

Для демонстрации используйте отдельную временную папку данных и пустую локальную базу задач. Модуль `demo` обрабатывает всю доступную ему очередь. Его нельзя совмещать с активным Contractor или `FS_PROJECTS_DIR`. Перед сменой исполнителя поставьте Worker на паузу и дождитесь `reserved: 0`. Если демо отключили во время попытки, Worker при восстановлении сверяет уже отправленный `Finish`. Подтверждённое завершение сохраняется. При неподтверждённом результате Worker удерживает резерв для разбора и не отправляет синтетический результат. Перезагрузка не меняет исходный режим паузы.

## Проверить с нуля

Из каталога `worker/` выполните `go test -count=1 -run TestCLI -v ./cmd/forge-spirits`. Тест собирает настоящий бинарник, поднимает демон в отдельном процессе, проверяет коды выхода, повтор ключа, отключение зрителя, очередь, отчёт, скачивание, отмену и перезапуск. Тестовый профиль удаляется.

Для ручного прогона нужен также `jq`. Этот пример оставляет данные в показанном временном каталоге.

```sh
profile=$(mktemp -d /tmp/forge.XXXXXX)
export FS_CONFIG="$profile/worker.yaml"
export PATH="$profile:$PATH"
go build -o "$profile/forge-spirits" ./cmd/forge-spirits
unset FS_PROJECTS_DIR
forge-spirits init
printf 'version: 1\ndurationMs: 1800\n' > "$profile/demo.yaml"
sed 's/^modules: \[\]$/modules: [{id: demo, enabled: true, configFile: demo.yaml}]/' "$FS_CONFIG" > "$profile/demo-worker.yaml"
export FS_CONFIG="$profile/demo-worker.yaml"
forge-spirits config validate
forge-spirits config doctor
forge-spirits serve &
pid=$!
sleep 1
forge-spirits project init site --root .
task=$(forge-spirits --json task create site --title "Демо" \
  --criterion "Проверить манифест" | jq -er .data.taskId)
forge-spirits task queue site "$task" --revision 1 --key enqueue-once
forge-spirits task queue site "$task" --revision 1 --key enqueue-once
sleep 3
forge-spirits task show site "$task"
attempt=$(forge-spirits --json attempt list site "$task" | jq -ec '.data | select(length == 1) | .[0]')
forge-spirits session tail "$(echo "$attempt" | jq -r '.sessionIds[0]')"
report=$(echo "$attempt" | jq -er .reportId)
forge-spirits pause --key hold
forge-spirits stop
wait "$pid"
forge-spirits serve &
pid=$!
sleep 1
forge-spirits --json status | jq -e '.data.paused == true'
forge-spirits command show hold
forge-spirits report show "$report"
artifact=$(forge-spirits --json report show "$report" | jq -er '.data.artifacts[0].artifactId')
forge-spirits artifact get "$artifact" --output "$profile/package.json"
forge-spirits stop
wait "$pid"
```

В этом примере попытка занимает около 1,8 с. Если машина загружена, дождитесь `completed` в `attempt list` перед чтением отчёта. Для следующей задачи снова запустите `serve` и выполните `resume` во втором терминале. Процесс работает на переднем плане. SIGINT и SIGTERM сохраняют пользовательский режим паузы.

## Управление

Команды и параметры доступны через `--help`. Глобальный `--json` выдаёт одну запись на команду, с `--follow` выдаёт NDJSON при изменении снимка. Обычный вывод показывает форматированные данные и ключи в stderr. Для автоматизации используйте `--json`.

| Команда | Семантика |
| --- | --- |
| `init`, `config validate`, `config doctor` | Создание без перезаписи, проверка формы, отдельная локальная диагностика без открытия БД |
| `status`, `module list` | Поколение, пауза, очередь, выполняемые и зарезервированные слоты, состояние каналов, модули |
| `pause`, `resume`, `command show ID`, `stop` | Пауза запрещает выдачу. Ключ команды служит её ID. Повтор старого stop не завершит новый процесс |
| `project init ID --root PATH`, `project list` | Локальная регистрация существующего каталога. Путь разрешается на стороне клиента |
| `task create P --title T`, `task edit P ID --revision N --title T` | Полная замена полей при правке, включая `--description`, повторяемые `--criterion` и `--depends-on` |
| `task list P`, `task show P ID`, `task queue P ID --revision N`, `task delete P ID --revision N` | Карточки принадлежат TaskService. Для повтора неудавшейся задачи требуется явная постановка с текущей ревизией |
| `attempt list P ID`, `attempt cancel ATTEMPT` | Сведения о попытках и подтверждение запроса отмены конкретного запуска. Итог смотрите в списке |
| `attempt inspect ATTEMPT`, `attempt resolve ATTEMPT PROOF --confirm-stopped --confirm-effects` | [Локальный разбор потери процесса](contractor.md#разбор-потери-процесса). Ключ операции задаёт выданный при осмотре PROOF |
| `session tail SESSION --follow`, `logs --attempt ATTEMPT --follow` | Просмотр снимков каждые 150 мс, до 1000 строк демо. Ctrl+C отключает только просмотр |
| `report show REPORT`, `artifact get ARTIFACT --output PATH` | Локальная квитанция, проверенный файл до 8 МиБ в новый путь. Существующий файл не заменяется |

Коды выхода — 0 успех, 1 прочий отказ, 2 аргументы или конфигурация, 3 нет демона или источника, 4 отказ доступа, 5 конфликт, 6 исход не подтверждён. Для записей можно задать `--key`. При потере ответа запросите команду по ID либо повторите исходную запись с тем же ключом и полями. Для `init` и выгрузки файла действует защита по пути, они не ведут отдельный журнал ключей.

## Настройки и владение данными

Порядок выбора файла — `--config PATH`, затем `FS_CONFIG`, затем `${XDG_CONFIG_HOME:-$HOME/.config}/forge-spirits/worker.yaml`. Настройки перечитываются при запуске. [Схема](../contracts/worker/v1/config.schema.json) встраивается при сборке. Поддерживается один строгий документ без нестандартных тегов, алиасов, повторных ключей и подстановок. Относительные пути профиля разрешаются от YAML, БД и артефакты от `dataDir`. Для Unix-сокета нужен короткий путь. Храните профиль и данные в личном каталоге. Процесс владеет `worker.lock`, доступ к каталогу и `control.sock` ограничен владельцем. CLI проверяет тип, права, владельца, версию и workerId.

- [Локальный профиль](../contracts/worker/v1/local.yaml) выбирает SQLite для задач и истории, локальные файлы для BlobStore. `state.db` содержит привязку к workerId и AuthorityID, паузу, намерения, команды и попытки. `initiallyPaused` действует только при создании. Смена источника требует отдельного профиля данных или согласованной миграции.
- Для подключённого режима добавьте секцию `backend` из [примера](../contracts/worker/v1/connected.yaml) к локальному профилю и укажите свои адреса и сертификаты. Для PostgreSQL задайте `tasks: {driver: postgres, dsnRef: env:FS_WORKER_DB}` с [отдельным логином](../taskpg/README.md). Для задач в PostgreSQL явно подключите исполнитель. Пример S3 проходит только проверку формы. Вместо него можно подключить [Supabase Storage](../blobhttp/README.md) через `artifacts: {driver: supabase-storage, endpoint: "https://PROJECT.supabase.co", bucket: reports, accessRef: env:FS_STORAGE_KEY}`. Отдельно закрепите адрес и бакет в FS_STORAGE_ENDPOINT и FS_STORAGE_BUCKET. Автоматического перехода на другую БД нет. Ссылки `env:NAME` и `file:/absolute/path` читают только демон и явная диагностика. Секреты не передаются в CLI.
- В `modules` доступны настройки встроенного `demo`. Для имитации отказа замените пустой список на `modules: [{id: demo, enabled: true, configFile: demo.yaml}]`. В соседнем файле задайте `{version: 1, durationMs: 1800, fail: true, unknownDelivery: true}`. Диапазон 10–30000 мс. Флаги независимы. Первый даёт `failed`, второй сохраняет отдельную синтетическую квитанцию `branch/unknown` и удерживает рабочую копию. Git не вызывается. При `enabled: false` новые задачи остаются в очереди. Незарегистрированные включённые модули отклоняются.

## Встраивание и восстановление

Пакет `forge.local/worker/tasksqlite` импортирует только стандартную библиотеку, SQLite и контракт. В общей тестовой сборке передайте интерфейсы одного экземпляра обеим сторонам. Корневой пакет Worker не импортирует сгенерированный proto. Клиент транспорта собирается в `cmd/forge-spirits`.

```go
db, err := tasksqlite.Open(absolutePath)
if err != nil { return err }
defer db.Close()
// Backend получает db как taskservice.Catalog и taskservice.Editor.
w, err := worker.Open(ctx, cfg, worker.Ports{Tasks: db})
if err != nil { return err }
defer w.Close()
return w.Run(ctx)
```

`RegisterProject(ctx, write, projectID, root)` — локальное расширение администратора. Для выдачи закрытого Grant из Lookup требуется `db.ForWorker(workerID)`. Worker привязывает SQLite при сборке. Внешний TaskService должен сам ограничивать область владельца. Через Ports можно также передать Logs, Sessions, Reports и Blobs. Внедрённые реализации закрывает вызывающая сторона. Для двух процессов нужен один согласованный источник и совпадающий AuthorityID. Два независимо созданных файла SQLite не синхронизируются.

TaskService использует BEGIN IMMEDIATE. Карточка, ревизия, ключ намерения и запись Watch фиксируются вместе. При изменении снимка токен следующей страницы устаревает. Provisioner просыпается по Watch и периодически переснимает каталог, проверяет полную карточку и зависимости. Supervisor удерживает слот с момента резервирования до сверки. Допуск действует минуту. Демо короче этого срока. Истёкший допуск не разрешает повторный запуск. Перед Acquire, публикацией и Finish сохраняется этап. После сбоя выполняется Lookup или Stat. После восьми неудачных сверок исход остаётся видимым как unknown и требует разбора. Состояние исполнения и квитанции доставки разделены.

Оба исходящих канала используют mTLS. На Connect отправляется Hello, WSS привязан к выданному connectionId. Экспоненциальная задержка с разбросом и пауза после шести отказов ограничивают переподключения. При потере WSS остаётся управление. Курсор seq живёт в пределах epoch, сохраняются неподтверждённые кадры. При пропуске истории передаётся новый снимок. В Hello объявляется `sessions`. Если Welcome не разрешает эту возможность, Worker скрывает строки и ссылки на сессии, в том числе при переподключении. При обрыве снимка до подтверждения Worker повторяет его с исходными номерами. Если журнал утрачен, повышение позиции полного снимка требует явного resync от Backend.

Внутренний флаг `available` подтверждает совпадение объекта с отчётом по Stat у Worker. Backend отдельно проверяет права пользователя и свой экземпляр BlobStore. Без общего пространства объектов скачивание через панель недоступно. Штатный `forge-backend -demo` использует отдельный каталог задач в памяти. Для общей карточки нужно передать Backend и Worker один TaskService с тем же AuthorityID. Совпадение имени проекта `site` этого не обеспечивает. Проверка личности клиентского сертификата и прав оператора лежит на Backend.

Ограничения первой версии — небольшие доверенные локальные проекты, запись карточек одним набором на проект, общий снимок состояния и история без автоматической очистки. Восстановление зависших допусков после окончательного истечения, установка внешних модулей, выпуск сертификатов и реальные публикации требуют отдельных процедур. Нет подключения к действующим облачным данным.

## Воспроизводимость

```sh
# Из worker/. Генерация нужна после изменения общих контрактов.
sh generate.sh
go mod verify
go test ./...
go vet ./...
go test -race ./...
```

Скрипт использует установленный protoc (проверено с 36.2), временный GOBIN, protoc-gen-go v1.36.11 и protoc-gen-go-grpc v1.6.1. Локальный import mapping помещает код в `internal/control`. Скрипт также синхронизирует встроенные схему и профиль. В каталоге выше запустите `uv run contracts/check.py`.

Тесты `internal/bridge` поднимают дублёр Backend на loopback с временным CA и отдельными сертификатами, проверяют кадры по общей схеме, разрывы, повтор и Lookup. Тест восстановления подменяет ответ Finish после фактического коммита SQLite. Эти проверки не подтверждают совместный запуск трёх приложений.

### Допущения при интеграции v1

В [storage/v1/store.go](../contracts/storage/v1/store.go) нет единой ошибки отсутствия объекта. Для сверки перед записью адаптеры Worker ожидают `os.ErrNotExist` при отсутствии сессии в Tail или файла в Stat. При других ошибках Worker удерживает попытку. Для общего контракта предлагается закрепить эквивалент `ErrNotFound` и идемпотентность Append, Upsert и Save при совпадении идентификатора и содержимого.

В [taskservice/v1/service.go](../contracts/taskservice/v1/service.go) Lookup не принимает владельца. В SQLite это решается привязкой экземпляра к Worker. Для межпроцессного клиента следует зафиксировать проверку аутентифицированного владельца на стороне службы. Регистрация проекта остаётся локальной административной операцией вне Editor.
