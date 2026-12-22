# Приватный persistence entrypoint OpenCode

Компонент `tools/opencode-persistence/` использует официальный SDK OpenCode 2.1.4 и неизменённый
CLI той же версии. Единственная каноническая точка входа выбирается существующим `config.opencode`.
Только точные аргументы Worker `serve --stdio --hostname 127.0.0.1 --port 0` запускают SDK с
`events.persist=true`; остальные аргументы передаются фиксированному `original/opencode` внутри
компонента. Environment не может выбрать другой оригинал; symlink и рекурсия запрещены.
Новые флаги Worker, root daemon и установка через каталог статических ELF не требуются.

## Совместимость и границы

Закрепление — upstream v2.1.4 `68bc26b7da1990ce10ffecfbc1e09eb13aa5d824`, stable channel `latest`.
Выбор `latest` следует `packages/script/src/index.ts`: релизный OPENCODE_VERSION без префикса 0.0.0 выбирает stable channel; бинарник закреплён SRI/SHA, не произвольной строкой версии.
У stable CLI имя БД — `opencode.db`; `OPENCODE_DB`, включая `:memory:`, сохраняет официальный смысл.
Маппинг соответствует `packages/cli/src/server-process.ts` и `database-path.ts`: Global/HOME/XDG,
config directory/file/content, project/Claude flags, models URL/path/fetch, watcher/fff, PTY handoff,
simulation, loopback и lease password. Ранние signal handlers устанавливаются до dynamic SDK import.
При отмене закрывается Scope, затем stdin; EOF освобождает сервер и принадлежащие ему процессы.

Цель — приватный API Worker, а не идентичность CLI web UI. Приватный WebUi transform не копируется.
Service mode, tunnel и регистрация службы остаются оригинальному CLI через passthrough. Метаданные
`latest` закреплены для stable выпуска, а не определяются из непроверенного окружения. Версия и
совместимость БД дополнительно проверяются исходным CLI. Другие версии требуют отдельного изменения
источника, закрепления артефактов и проверки контракта.

## Source и platform artifact

`package-lock.json` закрепляет SDK и транзитивные зависимости; исходники архитектурно нейтральны.
Сборка выполняется только на чистом Linux x64 с Node 24.22.3 в **новом** каталоге:

```sh
node tools/opencode-persistence/build.mjs /tmp/unique-opencode-persistence
node tools/opencode-persistence/check.mjs /tmp/unique-opencode-persistence
node test/opencode-persistence-linux.mjs /tmp/unique-opencode-persistence
```

Скрипт копирует standalone package в этот каталог и выполняет там `npm ci --ignore-scripts`.
Оригинальный Linux x64 CLI скачивается из официального npm tarball, проверяется SRI всего архива и
SHA-256 бинарника из `release.json`. Manifest содержит хэш полного дерева, платформу, Node и размер.
Внешние symlink запрещены, внутренние учитываются в хэше. Компонент ограничен 1 GiB; до сборки
требуется 3 GiB свободного места для архива, распаковки и зависимостей. Это сборщик и проверка,
**не production installer**: он не меняет PATH, `config.opencode`, очередь или службы.

ARM64 proof не заменяет сборку x64. `node_modules` не загружается в tracker: размер превышает
лимит вложения 50 MB. В отчёт идут только компактные manifest и proof; полный artifact хранится
в защищённом platform-specific хранилище владельца. Код, зависимости и оригинальный CLI при
promotion должны быть недоступны на запись агенту. Проверка целостности не заменяет это владение.
Перед promotion нужны независимое review, точный target preflight, отдельный root-допуск,
сохранённый прежний entrypoint/config и обратимое атомарное переключение. Авто-resume этим не включается.

## Проверки без провайдера

CI `.github/workflows/opencode-persistence.yml` собирает отдельный package на Linux x64 Node24.22.3.
`test/opencode-persistence-dispatch.test.mjs` проверяет passthrough без SDK, запрет подмены оригинала
и остановку во время import. Настоящий Linux proof создаёт пустой HOME, проверяет auth, порядок
конфигов, их reload, file read/find, MCP catalog discovery, native PTY, закрытие детей, EOF/SIGTERM,
сохранность сессии/durable log и видимость той же БД оригинальному CLI. Prompt и обращения к модели
отсутствуют; catalog fetch выключен только окружением proof, а не принудительно bootstrap.

MCP catalog discovery не является model-dispatched tool/codemode acceptance. Успешный find при
включённом fff не удостоверяет отсутствие внутреннего fallback. Публичный config reload не раскрывает
идентичность native watcher backend. Исполнение Claude skills и полный CLI web UI не входят в этот proof.
Живые маршруты и память принимаются отдельно в #1021/#1083; production-флаг остаётся выключенным.

Manifest — контроль целостности, **не подпись и не самостоятельный trust anchor**. До внутренней
проверки promotion обязан сопоставить внешний доверенный CI artifact hash и exact source head.
Заменённые одновременно manifest и дерево не доказывают происхождение. Checker сначала ограничивает
stat-обход 50000 объектами и 1 GiB, затем читает обычные файлы через O_NOFOLLOW/fstat блоками 64 КиБ;
JSON metadata ограничена 4 MiB. Sparse oversized файл отклоняется до чтения и хэширования.

## Компонент для операторского review

После успешных proof и повторной проверки CI создаёт отдельный artifact
`opencode-persistence-component-linux-x64` со сроком хранения один день. Это CI artifact,
не GitHub Release и не разрешение на установку. Он содержит только исходный компонент, lock,
закреплённый оригинальный CLI и Linux x64 зависимости; HOME, ключи и входы evidence не добавляются.
GNU tar нормализует порядок, mtime, владельцев и extended-header timestamps; gzip не записывает
имя/время. Архив создаётся вне дерева компонента, ограничен 300 MiB, полный компонент — 1 GiB.
Он загружается отдельно без повторного сжатия, не через tracker с лимитом 50 MB.

Оператор выбирает успешный **push-run** утверждённого exact head в нужном репозитории и скачивает
artifact этого run, а не последний artifact по имени. Проверяются sourceHead, event=push, runId,
платформа linux-x64 и внешний доверенный SHA-256 из принятого CI evidence. Перед распаковкой
сверяются фактические bytes/hash архива и sidecar; sidecar из того же скачивания сам по себе
не является внешним якорем доверия. Только после этой сверки допустимы защищённая staging-распаковка
и внутренний checker. Срок хранения требует заранее сохранить принятый artifact в защищённом
хранилище владельца либо получить новый успешный push-run того же принятого источника. Никакая
часть этого шага не меняет production и не запускает npm на production.

## Маршрутизация через proxy из окружения

Точный приватный stdio-entrypoint настраивает встроенный Node `setGlobalProxyFromEnv()` до импорта SDK при наличии существующих HTTP(S) proxy-переменных. Поддерживаются имена в верхнем и нижнем регистре; действует `NO_PROXY`. Адреса и credentials proxy не выводятся. Некорректная конфигурация останавливает запуск с фиксированной ошибкой без исходного URL, cause или прямого fallback. Native CLI passthrough не импортирует SDK и сохраняет свой транспорт.

Проверка без токенов использует настоящий SDK RequestExecutor/FetchHttpClient, локальный HTTPS endpoint и CONNECT proxy с доверенным тестовым сертификатом. Проверяются SDK POST, global fetch запросов формы catalog/auth, обход loopback по NO_PROXY, отказ proxy и недоверенный TLS без прямого fallback или повторного POST. Отдельная проверка некорректного proxy URL с контрольным credential-маркером подтверждает отсутствие утечки в stdout/stderr и сетевых обращений. Это фиксированные тестовые запросы, а не inference, приёмка OAuth или полного provider/model protocol. CI выполняет proof на Linux x64 Node24.22.3 с чистой закреплённой dependency closure до публикации component artifact. Проверка TLS остаётся включённой.
