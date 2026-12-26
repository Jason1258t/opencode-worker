# Forge Spirits Backend

В общем профиле можно подключить [библиотеку моделей и сводку](../gateway/README.md) флагами -connections и -analytics. Для [Supabase Storage](../blobhttp/README.md) задайте -artifacts supabase-storage и FS_STORAGE_ENDPOINT, FS_STORAGE_BUCKET, FS_STORAGE_KEY в окружении службы. Проверьте соответствие проекту Worker до старта. Ключи и DSN не передаются в панель.

Модуль `forge.local/backend` реализует операции [OpenAPI v1](../contracts/panel/v1/openapi.yaml), публичный [поток панели](../contracts/panel/v1/stream.schema.json), двусторонний [WorkerControl.Connect](../contracts/worker/v1/control.proto) и [приём событий Worker](../contracts/worker/v1/events.schema.json). Для полной сборки нужны Go 1.26 и соседние каталоги `contracts/`, `taskpg/` и `worker/`. Библиотека Backend использует порты контрактов. Отдельная команда общей установки подключает tasksqlite и localstore без транспорта Worker.

## Общий профиль с постоянным хранилищем

Из `backend/` выполните

```sh
profile=$(mktemp -d /tmp/forge.XXXXXXXX)
go run ./cmd/forge-backend-shared -local-user -data-dir "$profile/data" -tasks sqlite -init-project site
```

Укажите этот же приватный каталог 0700 как dataDir Worker. Для повторного запуска используйте прежний путь. В нём находятся tasks.db, backend.db и artifacts/. При уже зарегистрированном проекте опустите -init-project или передайте прежний -project-root. Доступ к панели открыт только на loopback с явным флагом -local-user для доверенной однопользовательской машины. Не публикуйте порт в сеть. За локальным прокси укажите -origin с фактическим origin браузера.

Для управления и истории добавьте `-worker home -ca ca.pem -cert server.pem -key server.key -client-cert worker.pem`. В профиле Worker укажите gRPC на `127.0.0.1:8443`, WSS на `wss://127.0.0.1:8444/internal/worker/v1/events`, тот же CA и пару ключей Worker. Необходим IP SAN сервера. Для полностью изолированной проверки выполните `python3 cmd/forge-backend-shared/smoke.py`. Скрипт собирает обе программы, выпускает временные сертификаты через openssl, ставит задачу дважды, перезапускает Backend и проверяет одну попытку и SHA-256 скачанного файла.

Для PostgreSQL сначала выполните [миграцию и настройку ролей](../taskpg/README.md). Укажите через секрет FS_PANEL_DB DSN редактора. Пример для новой установки с разрешением регистрировать site

```sh
go run ./cmd/forge-backend-shared -local-user -data-dir "$profile/data" -tasks postgres -init-project site
```

В этом режиме каталог задач принадлежит PostgreSQL. Локальная backend.db хранит проекции и команды. Для общего доступа к файлам нужен тот же каталог artifacts/. Не переключайте существующий профиль Worker на другой набор задач. При недоступности PostgreSQL автоматического перехода на SQLite нет. Проверка `go test -v -count=1 -run TestSharedProfile ./cmd/forge-backend-shared` использует настоящий Worker через Ports в тестовом процессе и HTTP-запросы панели. Драйвер PostgreSQL проверяется на локальном временном кластере с отдельными логинами для Backend и Worker.

## Сводка офиса

В forge-backend-shared настройка офиса независима от `-tasks`. Для локальной SQLite добавьте `-office-project site -office-roster PATH -office-dir DIR`. Для PostgreSQL замените `-office-dir` на `-office-dsn-env FS_OFFICE_READER_DB`. Передавать оба флага одновременно нельзя. Необязательный `-worker-profile PATH` добавляет список модулей из локального профиля Worker.

Из каталога backend после установки [схемы Office](../worker/office/postgres.sql) и настройки переменной окружения службы

```sh
go run ./cmd/forge-backend-shared -local-user -data-dir "$profile/data" \
  -tasks sqlite -office-project site -office-roster ../worker/office/example.json \
  -office-dsn-env FS_OFFICE_READER_DB
```

В переменной должен находиться DSN отдельного логина с ролью `forge_office_reader`. Укажите Unix-сокет или TCP с `sslmode=verify-full` и доверенным сертификатом. Передавайте только имя переменной в аргументах. Для [forge-office](../worker/cmd/forge-office/README.md) используйте отдельное окружение с ролью `forge_office_runtime`. Backend не получает секрет исполнителя. При ошибке подключения запуск прерывается. Перехода на локальный журнал нет.

В `GET /api/v1/operations` возвращаются до 200 последних поручений выбранного проекта с ID, типом, адресатом, статусом и сроком. Тексты, история и личные заметки остаются вне панели. Фильтр проекта применяется в приложении. Роль БД имеет доступ к проекции всех проектов этой установки. Для независимых границ доверия разделяйте базы. После изменения состава или правил перезапустите Backend.

Локальная сквозная проверка из backend требует initdb и pg_ctl в PATH. Она создаёт одноразовый кластер на закрытом Unix-сокете, собирает CLI, выдаёт поручение, проверяет повтор, запуск, подготовку промпта, диспетчер и кеш. Через HTTP проверяет доступ отдельной роли только к сводке.

```sh
FS_TEST_INITDB=1 go test -count=1 -race -v -run TestOffice ./cmd/forge-backend-shared
```

## Локальный запуск без Worker и Frontend

Из `backend/` выполните

```sh
go run ./cmd/forge-backend -demo -db "$(mktemp -d)/backend.db"
```

Команда открывает HTTP на `127.0.0.1:8080`. Для остановки нажмите Ctrl+C. Флаг `-demo` обязателен. Локальная личность имеет все права. Программа проверяет адрес слушателя, удалённый адрес, Host и Origin. Не публикуйте этот порт и не проксируйте его с внешнего интерфейса.

В другом терминале выполните

```sh
origin=http://127.0.0.1:8080
api=$origin/api/v1
tasks=$api/projects/site/tasks
curl -fsS "$api/projects"
curl -fsS "$api/workers"
card=$(curl -fsS "$tasks" -H "Origin: $origin" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-create' \
  -d '{"title":"Проверить страницу","description":"","criteria":["360 px"],"dependsOn":[]}')
echo "$card"
id=$(printf '%s' "$card" | python3 -c 'import json,sys; print(json.load(sys.stdin)["taskId"])')
for n in 1 2; do
  curl -fsS "$tasks/$id/queue" -H "Origin: $origin" -H 'Content-Type: application/json' \
    -H 'Idempotency-Key: demo-queue' -d '{"expectedRevision":"1"}'
done
curl -fsS "$tasks"
curl -fsS "$tasks/$id/attempts"
```

Оба ответа очереди содержат `queued`, `revision="2"` и `generation=1`. Попыток нет. Для PUT и DELETE требуется заголовок вида `If-Match: "2"`. Каждое новое намерение требует свой `Idempotency-Key`. При потере ответа используйте тот же ключ с теми же данными. Для следующей страницы передайте `nextCursor` как параметр `cursor`. Поле `cursor` ответа используется для подписки и одинаково на всех страницах одного снимка.

Карточки, квитанции правок и события проекта демо живут в памяти до остановки процесса. Каждый новый набор получает собственный AuthorityID. SQLite хранит состояние управления, историю команд, проекции и позиции потоков. Для повторного открытия той же SQLite укажите прежний путь с `-db`. Старые попытки не появятся в новом проекте с тем же именем.

## Панель через один origin

Запустите Backend с `-demo -origin http://127.0.0.1:5173`. В режиме реального API Vite должен слушать только loopback и передавать HTTP и Upgrade по одному правилу. Фрагмент конфигурации Vite

```ts
server: {
  host: '127.0.0.1', port: 5173, strictPort: true,
  proxy: { '/api/v1': { target: 'http://127.0.0.1:8080', ws: true } }
}
```

Откройте `http://127.0.0.1:5173`. Оставьте исходный Origin браузера. Адрес публичного WS в этом примере — `ws://127.0.0.1:5173/api/v1/events`. Входящий `subscribe` содержит одну область и курсор HTTP-снимка, например `{"type":"subscribe","scope":{"projectId":"site"},"after":"<cursor>"}`. Для Worker берите курсор из snapshot, для пары workerId и sessionId из Session. После `ready` сохраняйте курсор каждого обработанного изменения. После `reset` получите новый снимок и откройте новую подписку. При отзыве доступа соединение закрывается с кодом 1008.

## Сборка со своими адаптерами

- Передайте в `backend.New(cfg, catalog, editor)` две роли одной канонической службы. Только Editor меняет задачи. Адаптер отвечает за проверку зависимостей, транзакции, дедупликацию по субъекту, области и ключу, журнал Watch и хранение исходного результата. Сервер передаёт тип операции, значения полей и ревизию. Тестовый `demo.NewTasks()` обслуживает проект `site`, реализует Catalog и Editor без Execution.
- В `Config` задайте Database, Origin, Authenticate и Allow. Для реальной сессии Authenticate должен проверять cookie `__Host-forge` и возвращать пустую строку при отказе. Allow получает operationId или `subscribe` и доступные идентификаторы. Проверяются маршрут, затем принадлежность и конкретный объект. Обработчики доступа вызываются конкурентно, должны быстро возвращать решение и не обращаться обратно в Backend. Выдача сессий вне этого модуля.
- Для `Config.Workers` зарегистрируйте workerId, имя, SHA-256 DER клиентского сертификата, AuthorityID набора и разрешённые возможности. Идентификатор из Hello сверяется с регистрацией и Catalog перед выдачей данных исполнения. Для замены источника нужен новый epoch и полный снимок. В отдельном процессе нельзя привязать локальную БД Worker к независимому демо по совпадающим идентификаторам задач.
- Подключите `Config.Blobs` к приватному неизменяемому BlobStore. Backend сверяет связь отчёта с попыткой, проект, права, ID, размер и SHA-256 через Stat и передаёт точный объект в Open. Целостность содержимого при записи и неизменяемость гарантирует поставщик. Worker отправляет в снимке `available=false`, поскольку не может проверить доступ Backend. Backend заново определяет доступность для текущего пользователя по своим правам и результату Stat, в том числе при скачивании. Без хранилища файл недоступен.
- Публикуйте `Panel()` за HTTPS, `ControlServer(tlsConfig)` на отдельном порту gRPC и `WorkerEvents()` на HTTPS с `tls.RequireAndVerifyClientCert`. На обоих внутренних каналах требуются доверенная цепочка и зарегистрированный отпечаток. Не направляйте внутренний WSS в браузерный прокси.

Для локальной диагностики транспорта с уже выпущенными **тестовыми** сертификатами доступны флаги

```sh
go run ./cmd/forge-backend -demo -worker w1 -grpc 127.0.0.1:8443 -events 127.0.0.1:8444 \
  -ca ./test-pki/ca.pem -cert ./test-pki/server.pem -key ./test-pki/server.key \
  -client-cert ./test-pki/w1.pem
```

Worker сам открывает Connect, затем `wss://127.0.0.1:8444/internal/worker/v1/events`. Без флага `-worker` оба внутренних слушателя выключены. Для проверки полного обмена без подготовки сертификатов запустите сетевые тесты ниже.

## Восстановление и границы

- Перед отправкой команды SQLite фиксирует pending, субъект, ключ, команду и срок начала 30 секунд. Поддержаны pause, resume и cancelAttempt. Значение paused берётся из подтверждённого State. После обрыва или потери ответа исход остаётся unknown до сверки. При новом Connect отправляется Lookup по исходному ID. На живом соединении сверка начинается на первом тике спустя 5 секунд без ответа, максимум три обращения на команду с растущей задержкой. Если после рестарта Worker не нашёл ID, ответ `unknown/not_found` с текущим epoch оставляет прежнее намерение неизвестным. Положительная квитанция по-прежнему требует исходный epoch. Автоматического повтора действия нет.
- Через три периода без heartbeat управление помечается недоступным. Старые epoch сохраняются в SQLite. При смене соединения прежний connectionId и его WSS отзываются. Потеря WSS сохраняет управление. Потеря gRPC позволяет уже открытому WSS продолжать работу до следующего Connect.
- Подтверждение seq следует за коммитом. Снимок собирается отдельно до snapshot.end. При пропуске Backend выдаёт один resync и пропускает оставшиеся кадры отвергнутой серии до следующего snapshot.begin без подтверждения. При смене epoch новая проекция начинается с нуля. Публичный журнал Worker ограничен 256 изменениями, хвост сессии содержит до 100 строк. Непрозрачные курсоры привязаны к субъекту и области и хранятся 24 часа с последней выдачи. Сообщения инструментов скрываются, подозрительный свободный текст маскируется до записи. Произвольные секреты невозможно надёжно распознать по форме, поэтому отправитель обязан исключать их у источника.
- Это однопроцессный локальный Backend. SQLite сериализует записи, проекция сохраняется целиком на Worker. Потоки Worker читают изменения раз в 150 мс. Полного архива сессий, распределённых блокировок и промышленной аутентификации здесь нет.
- Адаптеры возвращают общие ошибки [TaskService](../contracts/taskservice/v1/service.go). Пробельные заголовки и критерии дают HTTP 400, ошибки зависимостей дают 422, конфликт состояния даёт 409.

## Проверки и генерация

```sh
(cd .. && uv run contracts/check.py)
(cd ../contracts && go test ./... && go vet ./...)
go build ./...
go test -count=1 ./...
go vet ./...
go test -race -count=1 ./...
go test -v -count=1 -run 'TestTasksNoWorkers|TestEventsAndBlobs|TestChannelIndependenceAndCommands|TestLostReceiptRestart' .
```

Тесты поднимают локальные HTTP, WS, gRPC и WSS на временных портах, создают CA и сертификаты в памяти. Вместо приложения Worker используется клиент-дублёр на сгенерированном протоколе. Тест рестарта останавливает серверы, создаёт новый Backend с тем же файлом SQLite и сохранённым экземпляром TaskService. Для проверки используются общие фикстуры, валидаторы DTO, кадры обоих направлений и чтение после перезапуска.

Сгенерированные файлы входят в модуль. Для обновления из общих контрактов выполните `go generate ./...` из `backend/`, затем проверьте `git diff -- internal/control schemas.json`. Скрипт [generate.sh](generate.sh) использует protoc 36.2, protoc-gen-go v1.36.11, protoc-gen-go-grpc v1.6.1 и uv с PyYAML 6.0.3. Плагины устанавливаются во временный каталог. Локальный mapping указывает на `forge.local/backend/internal/control`. В одном процессе используйте только одну генерацию этого proto.
