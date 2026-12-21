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

## Источник и установка

По умолчанию `trustedQuotaSources` отсутствует: оба слота `unknown`.
Владелец отдельно утверждает установку collectors и конфигурацию (#1068).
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

Код канала поставляется по #1067. Установка реальных источников и доказательства
их происхождения — #1068. Два реальных одинаково bounded executor, атомарные
reserve/claim/hold и согласованная общая канарейка — #1069. Fresh ingestion сам
не включает этот допуск и не объявляет эти этапы выполненными.
