# Доверенные наблюдения квоты

`ocw quota show` читает свежесть, `ocw quota refresh SOURCE` получает новое наблюдение
из зарегистрированного защищённого источника. Используются обычный клиентский
config/token и авторизованный API воркера. POST `/quota/refresh` принимает ровно
`{"sourceId":"..."}`; путь, URL, бюджет, trust и ключ провайдера передать нельзя.
GET `/quota` и `trustedQuota` в `/status` показывают состояние обоих слотов.

Это канал получения наблюдений, не новый scheduler и не разрешение запуска.
`routingEnabled=false`: legacy quota pools, их used/reservations и диспетчеризация
не меняются. `remainingTokens` — остаток **на момент наблюдения**, не свободный
бюджет для reserve/CAS. Интеграция точного расхода/резервов остаётся в #1069.

## NVIDIA: решение владельца без ограничения бюджета

Для bounded admission защищённый конфиг может содержать
`"nvidiaUnlimitedAdmission":{"model":"nvidia/approved-model","transport":"approved-main"}`.
Это явное решение владельца для точной модели и транспорта main; по умолчанию отсутствует.
Оно снимает только проверку остатка NVIDIA в `checkBoundedExecutorAdmission`,
не выдаёт provider observation, remainingTokens или TTL. `/status` показывает решение
отдельно от `trustedQuota`: unknown провайдера остаётся unknown.

Scope, готовность исполнителя, назначение очереди, одноразовый grant и его срок сохраняются.
Обе owner policies возвращают полный taskBudget и локальный reserve15000.
У FreeLLMAPI отдельная политика бюджета задачи ниже. Решение не включает runtime, не расширяет инструменты,
не заменяет durable reserve/intent/CAS и не разрешает модельные пробы или канарейку.
Подключение одинакового bounded runtime и общая очередь принимаются отдельно по #1069.

## FreeLLMAPI: допуск по бюджету задачи

После решения владельца защищённый конфиг может содержать
`"freellmapiTaskBudgetAdmission":{"transport":"approved-free","maxTaskTokens":15000}`.
Pure gate принимает только точный freellmapi/model/transport и утверждённый bounded
profile route. Бюджет должен покрывать верхнюю границу задачи, не только минимальную
оценку: выдаётся reserveTokens15000 и taskBudget tokens15000/timeMs300000.
Это локальное ограничение задачи, а не remaining провайдера; `/status` показывает
политику отдельно. Unknown/expired provider observation не блокирует эту явно
утверждённую политику. Без неё остаётся прежняя проверка известной квоты. Если политика задана, но budget/model/transport
не совпал, known quota не обходит отказ. Это защищённое ограничение, не подсказка.

Владелец маршрута гарантирует только разрешённые бесплатные upstream; платный fallback
не допускается. Реальные 429/отказы учитываются, неизвестный расход остаётся unknown.
Pure gate не исполняет лимит: production adapter обязан обеспечить бюджет задачи,
долговечное намерение и single-use reserve/CAS/hold до запуска. Подготовка этой политики
сама не включает runtime и не разрешает контрольные генерации.

## Подготовка bounded-маршрутов FreeLLMAPI

`boundedFreellmapiRoutes` — отдельный список до16 точных защищённых `auto:<profile>`
маршрутов для bounded Markdown scope. Пустой по умолчанию. Например:
`["auto:ocw-groq","auto:ocw-cloudflare","auto:ocw-ovh"]`.
Это пример имён, не существующие автоматически созданные профили или принятые модели.
Reserved aliases (`default`, `smart`, `fast` и другие общие стратегии), URL,
wildcard и дубликаты запрещены. Старый `freellmapiModelAllowlist` и пилотный маршрут
`auto:ocworker-free` сохраняют свой отдельный контракт.

Владелец отдельно утверждает upstream/model/key-record/pool каждого gateway profile,
выключенные auto-include и непредусмотренный fallback, модельные возможности и бюджет.
Каталог и `supports_tools` дают кандидатов для подготовки; они не доказывают живые
инструменты, free eligibility или оставшийся бюджет. Не расширяйте общий профиль ради
проверки. Google остаётся исключённым до отдельного допуска #1130.
Добавление имени в конфиг само не создаёт профиль, readiness, quota или запуск.
Новые bounded-маршруты не участвуют в автоматических tool readiness probes:
существующий cache их не активирует. До отдельно принятого bounded runtime #1069
они удерживаются как not-ready без генераций. Остальные legacy маршруты этим не меняются.

## Источник и установка

По умолчанию `trustedQuotaSources` отсутствует: оба слота `unknown`.
Владелец отдельно утверждает установку collectors, если источник нужен, и конфигурацию.
Политики допуска и бесплатные маршруты принимаются по #1068.
Пример формы защищённого config, без секретов:

```json
{
  "trustedQuotaSources": [
    {
      "id": "main-quota",
      "executorId": "main",
      "provider": "nvidia",
      "account": "approved-account",
      "pool": "approved-pool",
      "model": "nvidia/approved-model",
      "transport": "approved-main",
      "file": "/var/lib/ocw-quota/main.json"
    },
    {
      "id": "free-quota",
      "executorId": "freellmapi",
      "provider": "freellmapi",
      "account": "approved-account",
      "pool": "approved-pool",
      "model": "freellmapi/auto:ocworker-free",
      "transport": "approved-free",
      "file": "/var/lib/ocw-quota/free.json"
    }
  ]
}
```

Имена аккаунтов/пулов — непрозрачные несекретные идентификаторы. Каждый источник
жёстко связан с одним executor/provider/account/pool/model/transport и фиксированным
абсолютным каноническим файлом. Wildcard, второй источник того же слота и URL нет.
Файл и все каталоги принадлежат root и недоступны на запись группе/остальным;
допускается sticky root-каталог вроде `/tmp`, но дочерний каталог защищён.
Обычный файл до16КиБ, без symlink/hardlink, читается открытым fd с проверкой
владельца/прав/размера и неизменности metadata. Quota-данные несекретны; например,
root:root0755 для каталога и0644 для файла. Runner не получает запись в источник.

Collector атомарно заменяет файл после доверенного наблюдения, а оператор выполняет:

```sh
ocw quota refresh main-quota
ocw quota refresh free-quota
ocw quota show
```

Не устанавливайте broad admin/unified ключ в runner. Collector использует разрешённый
account read-only API либо метаданные уже выполняемых обычных запросов; не делает
новую генерацию ради проверки квоты. Реальные collectors этим кодом не установлены.

## Формат наблюдения

Ровно поля: `schema:1`, `sourceId`, положительный целый `sequence`, шесть полей
binding (`executorId/provider/account/pool/model/transport`), `unit:"tokens"`,
`observedAt`, `expiresAt`, `state:"known"|"unknown"`, `remainingTokens`.
У known остаток — неотрицательное безопасное целое; ноль остаётся известным нулём.
У unknown — только null. Будущий observedAt и истёкший expiresAt отклоняются;
expiresAt не позже observedAt+30000мс. Получатель не переписывает часы источника.

Sequence не сбрасывается после restart collector. Более старое наблюдение, меньшая
sequence или иное содержимое той же sequence отклоняются. Точный повтор идемпотентен
и не продлевает TTL; после истечения повтор больше не принимается. Высшая sequence
хранится в SQLite после restart worker. Ошибка refresh не обновляет прежние часы.
После expiry статус expired, остаток null; неизвестный/несовпадающий binding — unknown.

Права файла доказывают получение от зарегистрированного collector, а не истинность
утверждений внешнего провайдера. Collector обязан подтвердить происхождение,
аккаунт, модель, пул, единицы и все применимые ограничения. Например, Groq
[описывает заголовки](https://console.groq.com/docs/rate-limits): remaining-tokens
относится к TPM, remaining-requests — к RPD; один такой заголовок не доказывает
полный остаток всех окон. Нельзя объявить dashboard estimate или произвольное
число доверенной квотой. Если разрешённого источника NVIDIA/Free нет — unknown.

## Проверки и дальнейшая приёмка

`node --test test/trusted-quota.test.mjs` проверяет CLI/API/SQLite, оба слота,
bindings, units, replay/conflict, expiry/restart, доступ и отсутствие изменения
legacy pools. Тестовый reader подставляется только внутри модуля теста, не через API.
Linux CI отдельно запускает root custody fixture с отказом записи другому UID;
это временные файлы CI, не настройка рабочего сервера.

Код канала поставляется по #1067. Установка политик допуска и точных бесплатных маршрутов — #1068.
Реальный collector устанавливается только при наличии полезного разрешённого источника;
неизвестный остаток не подменяет owner policies и не блокирует их. Два реальных одинаково bounded executor, атомарные
reserve/claim/hold и согласованная общая канарейка — #1069. Fresh ingestion сам
не включает этот допуск и не объявляет эти этапы выполненными.

## Пассивный учёт расхода (#1068)

`quota-journal.mjs` — изолированный журнал для проверки транспорта. Запуск
`node --test test/quota-journal.test.mjs` использует только loopback и временную SQLite.
Опция контроллера `passiveQuotaJournal` по умолчанию выключена.
При включении каталог, контроль, повтор транспорта, проверки инструментов
и скорости пишутся в `quota_http_calls` базы контроллера. Заголовки фиксируются до чтения тела.
Для OpenCode в каталоге попытки создаётся приватная `quota-*/calls.db`.
Локальный обработчик принимает POST chat/completions только по случайному пути
и передаёт поток фиксированному провайдеру слота без перехода по редиректам.
Проверка с тестовым сервером — `OPENCODE_TEST_BIN=$(command -v opencode) node test/pilot-cli-native-fixture.mjs`,
с глобальным конфигом добавить `OCW_GLOBAL_FIXTURE=1`.
Учитывается запрос воркера к шлюзу. Внутренние повторы шлюза требуют
отдельной сверки по request_id и ordinal. Не складывать оба уровня.
При отсутствии доказанной привязки account и pool равны unbound.
Базы попыток недоверенные, не открывать их с привилегиями оператора.
Журнал не регистрирует источники, не выдаёт
остаток и не участвует в выборе исполнителя.

Для каждого отдельного исходящего обмена вызывающий код задаёт непубличные
идентификаторы аккаунта и пула без секретов, маршрут, транспорт, тип нагрузки и
стабильный UUID. Вызов `begin` фиксирует намерение до отправки. Повтор того же
UUID блокируется до сети, новый физический повтор требует своего UUID.
`finish` допускает точное повторение квитанции и отвергает конфликт. При потере
ответа остаётся открытая запись. Незакрытые записи надо сверять и за пределами
окна отчёта. Изменять общую очередь по этой таблице нельзя.

`report` группирует модели одного пула и транспорта по времени старта в
полуоткрытом интервале [from, to), в миллисекундах Unix. `reportedTokens` —
сумма только явно сообщённых total_tokens. Не складывать её с reasoning и cache,
которые могут уже входить в итог. `missingUsage` включает и незакрытые вызовы.
Заголовки x-ratelimit учитываются раздельно по единицам. Значение reset без
проверенной семантики остаётся подсказкой. Retry-After задаёт задержку.
HTTP 429 сам по себе не доказывает нулевой остаток токенов.

Для подключения нужна граница отдельного HTTP-обмена ниже всех повторов.
`observeExchange` принимает один буферизованный ответ, без скрытых повторов
или редиректов. Для буферизованного OpenAI SSE до 1 048 576 символов принимается единственный
финальный блок usage с пустым choices перед [DONE]. При обрыве, повторе
или неизвестном формате расход остаётся неизвестным. Потоковые транспорты
без буферизации требуют отдельного наблюдателя в месте чтения потока.
SDK-шаг, запрос к auto-маршруту и отдельный запрос шлюза к поставщику имеют
разные идентификаторы. В общей цепочке учитывать фактического поставщика,
смены маршрута, кеш, контрольные вызовы, ошибки и фоновые проверки шлюза.
Ключ, используемый только воркером, не исключает общего лимита аккаунта.
Расчёт по опубликованным лимитам требует известных окон, базового остатка
и полноты наблюдений. Даже тогда это отдельная оценка для планирования.

### Сверка пассивного журнала

Запускать от непривилегированного владельца файлов на согласованных снимках.
Передать начало включительно и конец исключительно в Unix ms, затем пути к
базе контроллера и выбранным базам попыток.

```sh
node quota-report.mjs "$from" "$to" "$controller" "$attempt"
```

Сводка отражает только переданные базы. Одинаковые UUID в копиях считаются один раз,
конфликт снимков прерывает отчёт. Группировка по провайдеру, транспорту и назначению.
Время отбора — начало вызова. Незакрытые вызовы до окна идут в priorUnresolved.
reportedTokens суммирует только полученные итоги, missingUsage показывает пропуски.
Запись намерения не доказывает доставку. Сводка не вычисляет доступный остаток.

### Physical stream observations

When passive accounting is enabled, `physical_call_observations` joins the existing
ledger by `physicalCallId = quota_http_calls.id`. It contains monotonic offsets
from the local intent: request-finish dispatch, response headers, first bytes,
first recognized model event, first generated token (reasoning or text), first
visible text and upstream end. Request-finish proves the Node client boundary,
not provider receipt. Fetch without that boundary leaves dispatch time unknown;
response headers are recorded as separate evidence. Old ledger rows have no
retrospective physical proof. EOF, protocol completion, capped/tool finish reasons,
local delivery and reported/unknown usage are separate fields. Missing usage is
never zero and these observations do not produce quota admission.

Controller-owned retry loops supply a shared logical UUID and explicit ordinal.
Ordinary OpenCode logicalRequestId/retryIndex remain null: the installed V2 hooks
identify a session/model, but do not expose a request-specific retry identity.
A sequential fixture alone cannot prove concurrent request ownership. No session,
body, hash, timing proximity or caller-supplied header is used to infer it. Each physical call and refusal is counted independently; optional logical lineage
is not required for acceptance. OpenCode itself does not need modification. These are
diagnostic runner-side observations, not trusted quota or authenticated billing
evidence. Gateway internal attempts still need independent correlation; they are
not added as extra worker calls.

The native loopback fixture accepts `OCW_SYNTHETIC_RETRY=1` to exercise a synthetic
503 followed by a retry and a new tool-result turn. Run it with the installed
OpenCode binary and optionally `OCW_GLOBAL_FIXTURE=1`; it must not contact a real
model endpoint. This fixture does not consume the separately authorized #1070 smoke.

The report's `calls` groups are flat per provider/model/transport/purpose and reported
gateway route. They distinguish confirmed dispatches, HTTP statuses/refusals, 429,
transport failures, cancellation, incomplete/open streams and known/unknown usage.
Monotonic duration/TTFT/first-visible-text summaries include their sample counts;
missing timing is not zero. Older ledgers without physical observations remain
readable, with physical termination/timing unknown. Duplicate snapshots are not
added, and conflicting observations for the same physical ID are rejected.

The compatibility ordinary wrapper propagates the controller's passive-accounting
flag into its reduced execution config. The separately enrolled fixed bounded-docs
unit always records its own inference calls in its private runner directory. These
runner-side databases remain untrusted input for privileged operators; accounting
does not change admission, credentials, scope or publication permissions.

For the owner task-budget path, `taskBudget.tokens` is the protected admission/planning allocation;
it is not a measured input+output total or a provider remaining observation. The bounded transport
separately enforces request/output/time caps. In particular, FreeLLMAPI worker→gateway exchanges
and gateway→upstream attempts are different boundaries; internal gateway retries require separate
existing attempt evidence. Unknown usage stays unknown and no second attempt is authorized by it.
