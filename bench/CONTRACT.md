# Контракт инфраструктуры бенчей

Документ описывает контракт инфраструктуры оценки моделей (бенчей) в репозитории
`opencode-worker`: назначение каждого блока, схему манифеста, интерфейсы
адаптера, шлюза, кеша, судьи, smoke-проверки и сквозного конвейера, а также
повторяемую процедуру подключения новогоベンча.

Все реализации находятся в каталоге `bench/` и не имеют внешних зависимостей —
только встроенные модули Node. Нет зависимостей от `tfc-plans`, pack-сервера,
Supabase и сети.

## Блоки инфраструктуры

| Блок              | Файл                   | Назначение                                                                                                              |
| ----------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Реестр манифестов | `bench/registry.mjs`   | Регистрация, поиск по `id`, проверка совместимости с моделью/ролями/задачами/средой (`isCompatible`, `findCompatible`). |
| Подбор тестов     | `bench/selector.mjs`   | Отбор применимых тестов для модели; пропущенные тесты не обнуляют общий счёт.                                           |
| Шлюз выполнения   | `bench/gateway.mjs`    | Контракт `run/cancel/status/result`: запуск адаптера в изолированном процессе, таймаут, отмена, статус, результат.      |
| Кеш ответов       | `bench/cache.mjs`      | Ключ + `get/set/has/invalidate/clear`, сырой артефакт рядом с записью.                                                  |
| Судья (оценщик)   | `bench/judge.mjs`      | Вердикт `passed/failed/unverified/skipped`; `judge.version`, `judge.pinned`, независимая проверка.                      |
| Smoke-проверка    | `bench/smoke.mjs`      | Фиксированный holdout, машинная проверка, контроль бюджета (время/токены).                                              |
| Конвейер          | `bench/pipeline.mjs`   | `runPipeline`: манифест → совместимость → подбор тестов → кеш/шлюз → судья → smoke → итоговый вердикт.                  |
| Адаптеры          | `bench/adapters/*.mjs` | Реализация `run(input, ctx) → {score, output}` для конкретногоベンча.                                                   |

## Схема манифестаベンча

Полная схема и валидация — в `bench/manifest.mjs` (`validateManifest` /
`loadManifest`). Манифест — JSON-файл со следующими полями:

| Поле           | Тип          | Обязательно | Описание                                                                               |
| -------------- | ------------ | ----------- | -------------------------------------------------------------------------------------- |
| `id`           | строка       | да          | Уникальный идентификаторベンча в реестре.                                              |
| `version`      | строка       | да          | Версия манифеста/бенча.                                                                |
| `datasetHash`  | строка       | да          | Хэш набора данных — часть ключа кеша.                                                  |
| `license`      | строка       | да          | Лицензия 벤ча.                                                                         |
| `role`         | строка       | да          | Роль, под которой оценивается модель (например, `reviewer`, `assistant`).              |
| `capabilities` | массив строк | да          | Требуемые способности модели (например, `["text", "reasoning"]`).                      |
| `metrics`      | объект       | нет         | `{ direction: "more"\|"less", range: { min, max } }` — направление и диапазон метрики. |
| `judge`        | объект       | нет         | `{ version, rubric: { name, weight, max } }` — версия и рубрика оценщика.              |
| `budgets`      | объект       | нет         | `{ timeMs, memoryMb, tokens }` — бюджеты запуска.                                      |
| `command`      | строка       | нет         | Командаベンча (если применимо).                                                        |
| `adapter`      | строка       | нет         | Относительный путь к модулю адаптера от `bench/` (например, `./adapters/demo.mjs`).    |
| `isolation`    | объект       | нет         | `{ network, files, worktree }` — булевые требования изоляции.                          |
| `skipReason`   | строка       | нет         | Причина пропускаベンча; непустая —ベンч пропускается.                                  |
| `tasks`        | массив строк | нет         | Задачиベンча (пересекаются с задачами модели).                                         |
| `tests`        | массив       | нет         | Тестыベンча; каждый тест — объект с полями манифеста плюс `adapter` и `input`.         |

Валидация возвращает `{ ok, errors[] }` с понятными ошибками на русском.
Кэш загруженных манифестов инвалидируется при изменении `mtime` или размера
файла (`clearManifestCache`).

## Интерфейс адаптера벤ча

Каждый адаптер — ES-модуль в `bench/adapters/`, экспортирующий:

- `meta` — объект `{ id, name, description? }`.
- `run(input, ctx)` — функция, где:
  - `input` — входные данные теста (по схеме манифеста).
  - `ctx` — контекст выполнения `{ testId, runId, timeoutMs, cwd, env }`.
  - возвращает `{ score, output }` (`score` — число в диапазоне метрики,
    `output` — строка) или выбрасывает ошибку при некорректном входе.

Адаптер запускается шлюзом в изолированном дочернем процессе
(`bench/gateway-runner.mjs` через `import(adapter)`), без доступа к рабочему
worktree репозитория и без секретных переменных окружения.

Примеры: `bench/adapters/example.mjs`, `bench/adapters/review.mjs`,
`bench/adapters/demo.mjs` (третий, демонстрационный).

## Контракт шлюза

Реализация — `bench/gateway.mjs` (`createGateway`). Методы:

- `run({ testId, adapter, input, config }) → { ok, runId, status, startedAt }`
  — запускает адаптер в изолированном процессе с таймаутом и лимитом вывода;
  валидация входной/выходной схемы перед запуском.
- `cancel({ runId }) → { ok, status }` — отмена запущенного прогона.
- `status({ runId }) → { ok, status, runId }` — текущий статус
  (`queued/running/completed/failed/timeout/cancelled`).
- `result({ runId }) → { ok, status, score, output, artifact, error, finishedAt }`
  — результат завершённого прогона.

Отмена, ошибка и недоступность адаптера не приводят к вердикту `passed`.

## Контракт кеша

Реализация — `bench/cache.mjs` (`createCache`). Методы:

- `cacheKey({ promptOrInput, modelRevision, provider, gateway, harness, config, sampling, seed, datasetVersion })`
  — детерминированный ключ (sha256). Ключ включает вход (prompt/текст),
  ревизию модели, провайдера, шлюз, harness/config, sampling, seed и версию
  набора данных. Изменение любого из этих компонентов даёт новый ключ — старый
  кеш инвалидируется.
- `get(key)` — вернуть запись или `null`.
- `set(key, value, meta, rawArtifact)` — сохранить запись (файл + память),
  атомарная запись (tmp + rename); сырой артефакт рядом в `raw.json`.
- `has(key)` — проверить наличие.
- `invalidate(key)` — удалить запись (файлы + память).
- `clear()` — очистить весь кеш.

Версия оценщика (`evaluatorVersion`) хранится отдельно — не входит в ключ, но
записывается вместе с записью.

Инвалидация кеша: при изменении `prompt`/`вход`, `config`/`harness`/
`sampling`, ревизии модели, провайдера, шлюза или версии набора данных
(`datasetVersion`/`datasetHash`) формируется новый ключ, и старый кеш больше не
используется. Пока ключ не изменился, ответ переиспользуется без повторного
вызова модели.

## Контракт судьи

Реализация — `bench/judge.mjs` (`judge`, экспортируется также как default).

- `judge.version` — версия оценщика (`1.0.0`).
- `judge.pinned = true` — версия зафиксирована.
- `judge({ test, result, judgeVersion, independentVerification }) → { verdict, score, reason, evidence, judgeVersion }`
  где `verdict ∈ {passed, failed, unverified, skipped}`.

Правила:

- Selbstunterstellung той же версией судьи без независимой проверки не принимается:
  при `judgeVersion === judge.version` и `independentVerification === false`
  вердикт не может быть `passed` (становится `unverified`).
- Ошибка/отмена/недоступность прогона → `failed` (отмена → `unverified` в
  конвейере, не `passed`).
- Пропуск (`skipReason`) → `skipped`.
- Иначе машинный порог `max * 0.8`: при прохождении и независимой проверке —
  `passed`, иначе — `failed`.

## Контракт smoke

Реализация — `bench/smoke.mjs` (`runSmoke`). Проверка качества:

- фиксированный holdout (отдельный набор входов/ожиданий, не входящий в основной
  прогон теста);
- машинная проверка каждого holdout-кейса (вхождение ожидаемого в вывод);
- контроль бюджета (время `budgets.timeMs`, токены `budgets.tokens`);
- вердикт через версионированного судью с независимой проверкой.

## Сквозной конвейер

Реализация — `bench/pipeline.mjs` (`runPipeline`). Прогон одногоベンча:

1. загрузить и валидировать манифест (`validateManifest`);
2. проверить совместимость с моделью/средой (`isCompatible`);
3. отобрать применимые тесты (`selectTests`);
4. для каждого теста:
   - проверить кеш (`cache.get`) — при попадании переиспользовать ответ;
   - при промахе запустить адаптер через шлюз (`gateway.run`) и дождаться
     результата (`gateway.result`);
   - сохранить в кеш (`cache.set`) при успешном завершении;
   - оценить судьёй (`judge`) с независимой проверкой;
   - проверить smoke (`runSmoke`);
5. агрегировать вердикты тестов в итоговый (`passed/failed/unverified/skipped`)
   и общий счёт.

Изменение `prompt`/`config`/`dataset` даёт новый ключ кеша.
`cancel`/ошибка/недоступность не дают вердикта `passed` (отмена → `unverified`,
ошибка → `failed`).

## Как добавить новыйベンч (пошаговый алгоритм)

1. Создать каталог `bench/cases/<имя>/` и файл манифеста
   `bench/cases/<имя>/manifest.json` по схеме из `bench/manifest.mjs` (поля
   `id`, `version`, `datasetHash`, `license`, `role`, `capabilities`,
   `metrics`, `judge`, `budgets`, `adapter`, `isolation`, `skipReason`,
   `tasks`, `tests`). Уникальный `id`, не пересекающийся с уже зарегистрированными.
2. Создать адаптер `bench/adapters/<имя>.mjs`, экспортирующий `meta {id, name}`
   и `run(input, ctx) → {score, output}`.
3. Указать в тесте(ах) манифеста поле `adapter` — относительный путь к модулю
   адаптера (например, `./adapters/<имя>.mjs`).
4. Зарегистрировать манифест в реестре: `registry.load(путь к манифесту)` или
   `registry.register(manifest, { source })`. Повторная регистрация того же
   `id` — ошибка.
5. Проверить 벤ч через конвейер: `runPipeline({ manifest, model, environment,
gateway, cache, judgeFn: judge, datasetVersion })`. Ожидаемый итоговый
   вердикт — `passed`.
6. При необходимости использовать helper `bench/connect-bench.mjs`:
   `node bench/connect-bench.mjs <путь-к-манифесту.json>` — выполняет шаги
   1–5 и демонстрирует повторяемость процедуры.

Процедура повторяема: шаги 1–6 можно выполнить заново для любого другого
ベンча с новым уникальным `id`.

## Как инвалидируется кеш

Кеш инвалидируется изменением любого компонента ключа (`cacheKey` в
`bench/cache.mjs`):

- `promptOrInput` — текст/вход теста;
- `config` / `harness` / `sampling` — параметры прогона;
- `modelRevision` — ревизия модели;
- `provider` — провайдер;
- `gateway` — шлюз;
- `seed` — зерно генерации;
- `datasetVersion` / `datasetHash` — версия набора данных.

При изменении prompt/config/dataset ключ меняется, старый кеш больше не
используется, и на следующейmiss прогон выполняется повторно с записью в
новую запись кеша. Явная инвалидация: `cache.invalidate(key)` или `cache.clear()`.

## cancel / ошибка / недоступность

- Отмена прогона (`gateway.cancel`) или отмена по `AbortSignal` — итоговый
  вердикт конвейера не может быть `passed` (`unverified`).
- Ошибка адаптера/шлюза, некорректный вывод, таймаут, код выхода ≠ 0 —
  вердикт `failed`.
- Недоступностьベンча (нет адаптера, манифест не валиден, несовместимая
  модель/среда) — `failed` или `skipped`, никогда не `passed`.

## Демоベンч (подзадача 7)

Третийベンч (после `example` и `review`): `bench/cases/demo/`
(`manifest.json` + адаптер `bench/adapters/demo.mjs`, `id: demo`),
зарегистрирован в реестре и проходит `runPipeline` с вердиктом `passed`
(см. `bench/connect-bench.mjs`).

## Объективная HTTP-фикстура в штатном pipeline

`ocw quality pipeline-fixture --file scenario.json --db acceptance.db --run-id ID`
использует `runPipeline` с фиксированным манифестом одного suite-теста:
все три кейса `quality catalog` выполняет существующий `runQualityFixture`.
Сценарий и ограничения — README, «Журнал изолированного benchmark runner».
Адреса, credentials, adapter path, manifest, gateway и функции из JSON не принимаются.
Максимум — шесть локальных HTTP-попыток (по две на кейс), таймаут каждой до 1000 мс;
запрошенный лимит — по 128 токенов. Эти параметры не являются измерением usage.

Адаптер `bench/quality-fixture.mjs` реализует существующие gateway.run/status/result
внутри доверенного родителя. Он не запускает дочерний adapter и не создаёт новый
сетевой transport: используется только собственная HTTP-фикстура прежнего runner.
Судья читает сохранённый SQLite verdict по runId/journalHash/inputHash, проверяет
dataset/evaluator hashes и fixture provenance; `score/output/independentVerification`
из результата adapter не определяют оценку. Pipeline binding также содержит hash
фиксированного манифеста и текущего bridge-кода. Эти два hash относятся к текущему
представлению pipeline, не к историческому контексту HTTP-отправки: они не записаны
в capture journal. При replay исходный runner record связывается с текущим bridge;
это не утверждение, что первоначальная отправка уже шла через pipeline.
Сами ответы повторно не оцениваются и не сохраняются.

`runPipeline` принимает доверенную code-only функцию `smokeFn`; по умолчанию это
прежний `runSmoke`. В fixture-пути smoke явно skipped: evaluator уже проверил тот же
ответ, дополнительный gateway и повторные запросы не запускаются. Legacy pipeline
и demo-adapters продолжают использовать прежний путь; независимое качество для них
этим подключением не подтверждается (остаётся в #1013).

Replay ссылается на прежний journal и возвращает fixtureRequests=0; pipeline.cached
относится к legacy cache, который этот адаптер не использует. Незавершённый ID сначала
восстанавливается штатной `quality recover`, без отправки. Отмена прерывает runner,
а обёртка дожидается его остановки до закрытия SQLite. Сбои транспорта дают unverified
качество; неверный полный ответ — failed. `pipeline.score` — только результат синтетической
фикстуры. Верхний уровень сохраняет sourceKind=synthetic, qualityMeasured=false и
modelQualityScore=null. Никаких живых оценок, рейтинга или подключения к routing нет.

Этот путь отделён от bounded speed probe: admission, opt-in, per-executor budgets и
настройки `speed-probe` не используются и не изменяются. Подключение provider transport
отслеживается в #1013 и требует той же доверенной границы на каждую физическую отправку;
JSON score/output из `gateway-runner` такой границей не является.
