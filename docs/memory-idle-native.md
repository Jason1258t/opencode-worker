# Изолированная приёмка продолжения после давления памяти

`test/memory-idle-native.mjs` запускается только по одноразовому допуску на отдельном Linux runner.
Он использует штатные Worker, Instance, Executor и runner.mjs, настоящий user systemd и OpenCode.
Рабочий демон не участвует. Для production `memoryIdleAutoResume` остаётся выключенным до отдельной приёмки.

Сначала выполняется `npm ci && npm run check`. Native harness не входит в автоматический check и CI:
он обращается к настоящей NVIDIA и требует разрешения владельца. Подмены systemd и ответа модели отсутствуют.
Локальный HTTP-трекер является фикстурой; его результат не подтверждает доступ к production TaskService.

## Среда и допуск

Одноразовый образ `test/Dockerfile.memory-idle-native` содержит user systemd, Node 24, bwrap и
закреплённый ARM64 OpenCode 2.1.4 (`@opencode/cli-linux-arm64@2.1.4`), совпадающий по версии
с установленным Worker. Архив npm проверяется по SRI и закреплённому SHA-256. Контейнер запускается в отдельной
Docker Desktop VM с приватной cgroup namespace, без bind mount каталогов и сокетов рабочего хоста.
Для systemd нужен privileged контейнер; модель запускается штатным непривилегированным Executor
с PrivateUsers, NoNewPrivileges и закрытым доступом к контроллеру. Этот образ не устанавливается на home-server.

Владелец готовит защищённый каталог `root` (0700), содержащий только пустой `agentHome` и
`credentials/nvidia.key` (каталог 0700, файл 0600). Ключ не копируется в HOME модели.
Контроллер читает его и открывает ограниченный loopback relay. Relay передаёт настоящие HTTPS-ответы
NVIDIA, разрешает только точную модель, максимум два запроса и 512 выходных токенов на запрос,
не повторяет запросы, не следует перенаправлениям и не сохраняет содержание сообщений или ключи.
OpenCode получает только временный ключ relay, deny-all permissions и пустой MCP.

Допуск — файл 0600 владельца контроллера, вне `root`, с полями:

```json
{
  "kind": "ocw-memory-idle-native-v1",
  "uid": 10421,
  "machineSha256": "sha256 файла /etc/machine-id",
  "sourceSha": "точный чистый HEAD исходников",
  "expiresAt": 0,
  "maxStarts": 2,
  "production": false,
  "model": "nvidia/точный-id-из-каталога",
  "opencode": "/usr/local/bin/opencode",
  "opencodeSha256": "sha256 бинарника",
  "opencodeVersion": "opencode v2.1.4",
  "timeoutMs": 180000,
  "memoryIdleTimeoutMs": 250,
  "root": "/home/native/proof",
  "agentHome": "/home/native/proof/agent",
  "keyFile": "/home/native/proof/credentials/nvidia.key",
  "maxProviderRequests": 2,
  "maxOutputTokens": 512
}
```

Срок допуска должен быть в будущем, не дальше одного часа. Перед изменениями контроллер атомарно
создаёт `grant.consumed` с флагом wx и fsync. Повторный запуск требует нового явного допуска и пустой среды.
Команда: `node test/memory-idle-native.mjs /защищённый/путь/grant.json`.

## Границы доказательства

Harness создаёт локальный bare-origin, основной клон и два worktree. В первом сохраняются
staged/unstaged/untracked, во втором — независимые изменения. После native начала шага модели
контроллер получает тестовый pressure sample и ускоренный idle threshold. Это моделирование входа
датчика, а не физическая нехватка памяти хоста. Если idle не воспроизвёлся или не доказана остановка,
проверка завершается отказом без новой модельной попытки сверх допуска.

Отдельный процесс witness пишет systemd invocation, cgroup и /proc PID/UID/starttime/cmdline.
Проверяются освобождение предыдущей cgroup, закрытие SQLite/повторное открытие контроллера,
backoff, устойчивый normal sample, одна resume с той же сессией/веткой/моделью/поколением,
pre/post гигиена и сохранность обоих деревьев. Повторные вызовы launch не должны создать третью попытку.
Внешняя доставка не разрешена. Остановка при ошибке касается только unit созданной локальной задачи.

Доказательства остаются в `root/evidence`, каталоги попыток — в `root/control/runs`.
`verdict.json` описывает только успешно выполненные утверждения; `status.json` и `cleanup.json`
обязательны для сверки завершения. Незавершённая уборка требует ручной сверки. Перед передачей
артефактов владельцу нужно исключить environment, input.json и ключи; они не являются публичным отчётом.
Успешная изолированная проверка не включает production opt-in и не закрывает сетевую, инструментальную
и сервисную приёмку #1083.

## Условие совместимости журнала OpenCode

У CLI OpenCode 2.1.4 `serve --stdio` сохранение EventTable по умолчанию выключено.
Счётчик последовательности при этом существует, и endpoint журнала может вернуть только `log.synced`.
Один такой маркер не доказывает историю исполнения и не разрешает resume. Этот блокер отслеживается в #1021.
Штатный server/SDK API имеет параметр `events.persist`, но CLI этой версии его не предоставляет:
[bus options](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/core/src/bus.ts#L208),
[CLI server launch](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/cli/src/server-process.ts#L100).
Нужен отдельно принятый persistence-capable запуск настоящего OpenCode с той же привязкой сессии,
а не разрешение по terminal metadata или подстановка фиктивного журнала.

Начальный курсор полного replay не задаётся: событие с seq=0 должно попасть в проверку.
Приёмка требует непрерывной последовательности, точного aggregateID и завершающего `log.synced`
с watermark, равным последнему полученному seq. Пустая история, чужая сессия, разрыв, повтор маркера
и события после него отклоняются. Контракт — [EventLog.Synced](https://github.com/anomalyco/opencode/blob/68bc26b7da1990ce10ffecfbc1e09eb13aa5d824/packages/schema/src/event-log.ts).

Совместимость durable replay закреплена по типам схемы OpenCode 2.1.4: `session.instructions.updated` и
`session.tool.success` требуют version 2; остальные поддерживаемые события требуют version 1. Разрешён только явный durable-поднабор: создание, выбор агента/модели, доставка inbox, начало/прерывание выполнения, границы шага/текста/рассуждения и фазы безопасного чтения. Неизвестные типы, shell, revert, retry, compaction и ephemeral-фрагменты исключены. Неизвестная версия,
`session.deleted`, `session.forked` и неуспешный инструмент исключают автоматическое продолжение. Прерванный
шаг модели (`session.step.failed` version 1) сам по себе не означает внешнего действия: требуется полный
непрерывный журнал с итоговым `session.execution.interrupted` и точным `log.synced`.

Для точной модели `nvidia/nemotron-3.5-lightning-30b-a3b` транспорт фикстуры задаёт
`chat_template_kwargs.enable_thinking=false` и `force_nonempty_content=true`: ограниченные 512 выходных
токенов предназначены для прямого ответа при проверке lifecycle. Это не оценка качества модели.
Параметры фиксируются в безопасном evidence без текста запросов/ответов; настоящие ответы NVIDIA
передаются без подмены. Для других моделей транспорт эти параметры не меняет. Лимиты двух запросов,
одного resume и запрет инструментов остаются обязательными.
Отказ транспорта по локальной политике (в том числе исчерпание двух запросов) возвращает HTTP 403 и
безопасную запись `held`, чтобы SDK не повторял запрос как временный HTTP 429. HTTP-статус и байты
полученного ответа NVIDIA передаются без изменений.

Первый полный настоящий SSE-кадр streaming-ответа передаётся клиенту, затем транспорт фикстуры делает управляемую
паузу 3000 мс с отменой по disconnect. Терминальный первый data-кадр даёт `idle-unavailable`:
воспроизведение idle не заявляется. Фрагменты TCP собираются до полного SSE-кадра с пределом 64 КиБ; некорректный, оборванный либо слишком большой кадр отклоняется. Пауза применяется только к первому запросу, порядок настоящих байтов
сохраняется; после прерывания доставка оставшейся части ответа не обещается. Evidence содержит только
`pause-start`/`pause-end`, длительность и признак отмены. Давление памяти контроллера синтетическое;
это проверка lifecycle при управляемой паузе транспорта, без физического OOM или настоящей аварии сети.

Параметры прямого ответа описаны в официальных [NVIDIA Build](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b/build)
и [карточке модели NVIDIA](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16/blob/main/README.md).

SSE-пауза применяется только к успешному upstream-ответу `text/event-stream`. Ошибки HTTP и
ответы другого типа помечаются `idle-unavailable` и передаются с исходными статусом и байтами.
