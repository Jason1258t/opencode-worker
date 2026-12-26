# Локальный офис Forge Spirits

Пакет `forge.local/worker/office` хранит поручения, квитанции и опциональную память в отдельной SQLite. Рабочие места находятся в отдельных каталогах. Это журнал и правила взаимодействия сотрудников. Сам офис не запускает LLM, не выдаёт реальных прав на браузер, не исполняет проектный код, не публикует пакет и не удаляет кеши. Эти операции выполняет авторизованная служба со своей проверкой полномочий.

**Граница доверия.** Оболочка `forge-office` предназначена для локального оператора, который сам выбирает личность. Приложение должно получить actor из проверенной идентичности и самостоятельно выбрать доверенный Config. Не передавайте агентам флаги управления, базу, всю рабочую директорию или права системного пользователя офиса. Подкаталог desk помогает разделить материалы. Изоляцию недоверенного кода обеспечивает отдельный Contractor.

## Проверить с нуля

Из `worker/` выполните

```sh
go test -race -count=1 ./office ./cmd/forge-office
go vet ./office ./cmd/forge-office
root=$(mktemp -d)
go build -o "$root/forge-office" ./cmd/forge-office
office_request() {
  "$root/forge-office" -dir "$root/state" -config office/example.json -actor "$1"
}
deadline=$(python3 -c 'from datetime import datetime,timedelta,timezone;print((datetime.now(timezone.utc)+timedelta(hours=1)).isoformat())')
office_request coder <<JSON
{"action":"issue","project":"site","id":"web","kind":"capability","target":"browser","subject":"browser","attempt":"a1","expected":"Проверить вкладку","deadline":"$deadline","key":"ask-web"}
JSON
echo '{"action":"context","project":"site"}' | office_request browser
echo '{"action":"start","project":"site","id":"web","key":"take-web"}' | office_request browser
echo '{"action":"submit","project":"site","id":"web","key":"reply-web","text":"Синтетическая проверка","evidence":"fixture-01"}' | office_request browser
echo '{"action":"approve","project":"site","id":"web","key":"accept-web"}' | office_request coder
echo '{"action":"show","project":"site","id":"web"}' | office_request coder
```

Временный каталог остаётся у оператора. Код возврата 0 означает успешную операцию в журнале. Ошибки выводятся в stderr, результат — JSON в stdout. Все действия выполняются на одном проекте за запрос.

## Подключить к программному обработчику

```go
store, err := office.Open(dir, cfg)
if err != nil { return err }
defer store.Close()
res, err := store.Do(ctx, authenticatedActor, office.Request{
    Project: projectID, Action: "context",
})
if err != nil { return err }
// res.Context.Skill содержит встроенную процедуру роли.
// res.Context.Work передаётся модели как данные недоверенного источника.
```

[Пример состава](example.json) привязывает каждого сотрудника к отделу и роли в рамках проекта. При смене состава закройте старый экземпляр, обновите политику и откройте новый. CLI перечитывает политику при каждом запуске. Каталог оператора должен быть приватным, без сторонних записывающих процессов. Идентификаторы проекта, отдела, сотрудника, ордера и заметки состоят из строчных латинских букв, цифр, дефиса и подчёркивания. Первый символ — буква или цифра. Длина до 63 символов.

- `context` выбирает ровно один встроенный [Skill](skills/) для роли и до 16 поручений по приоритету, включая ответы для принятия. Просроченные отмечаются expired. Контекст не включает архив, память, источники сверки и полную историю. Офисный навык contractor относится к запросу среды и получению заключения о пакете. Для технической работы действует [отдельная процедура](../skills/contractor/SKILL.md) в песочнице.
- `inbox` возвращает открытые поручения адресата. `show` требует ID и право участника. `desk` предоставляет оператору путь рабочего места конкретной личности с учётом проекта, отдела и роли.
- `issue` требует id, kind, target, subject, expected и deadline в RFC 3339 на ближайшие 30 суток. Поля task и priority (0–9) необязательны. Для всех записей указывайте уникальный key. При потере ответа повторяйте неизменённый JSON. Дедупликация действует по проекту и актору, ответ содержит актуальную запись с replay. Иное намерение с тем же ключом отклоняется.

| kind | Маршрут | Ограничение |
|---|---|---|
| capability | contractor → environment | Нужен attempt. subject из capabilities |
| acceptance | contractor → acceptance | Нужны attempt и subject с SHA-256 пакета в нижнем регистре. В submit обязательны verdict pass или fail |
| delivery | acceptance → delivery | Нужен parent с pass и approved, те же SHA-256, попытка и задача. destination из destinations. Повторное поручение по тому же пакету и назначению не допускается |
| cleanup | supervisor → maintenance | subject из caches. Задача необязательна |
| documentation | supervisor → staff | subject указывает документ |
| research | staff → другой staff | subject указывает вопрос |
| review | publisher → curator | subject идентифицирует правило. sources содержит от 2 до 32 ID активных записей одного проекта |

Адресат берёт поручение через start, возвращает submit с text и идентификатором evidence либо deny с причиной. Инициатор принимает через approve или отклоняет через reject с причиной. Для отмены открытого ордера предусмотрен cancel с причиной. Ордер не наделяет дополнительными системными правами.

При потере подтверждения внешней операции зарегистрируйте unknown с evidence. Повтор действия заблокирован. После сверки у получателя используйте reconcile с text и evidence. Сверка разрешена и после срока. Подтверждение в офисе само по себе не доказывает внешний эффект. Авторизованный обработчик проверяет реестр квитанций и реальный результат на стороне получателя.

## Память и Obsidian

```sh
echo '{"action":"remember","project":"site","scope":"personal","id":"obs1","key":"write-1","text":"Вкладка должна загрузить документ","evidence":"run-1"}' | office_request alice
echo '{"action":"search","project":"site","query":"документ"}' | office_request bob
echo '{"action":"search","project":"site","query":"документ"}' | office_request alice
echo '{"action":"export","project":"site"}' | office_request alice
```

- При memory=false выдача, запись и публикация памяти отключены. Остальные ордера работают. Области personal, department и project проверяются в SQL до поиска. Смена отдела или роли закрывает старую персональную область. Межпроектная выдача запрещена. Бюджет текста по умолчанию составляет 8192 байта, максимум 65536.
- Временная сверка доступна куратору по `{"action":"search","project":"site","id":"review1"}` после start и до срока, отмены либо submit. Экспорт такого доступа запрещён. При публикации нужны разные ссылки на доказательства. Содержимое доказательств, исключения и допустимость обобщения проверяет человек или профильная служба.
- В submit куратор передаёт только готовый к распространению text. Отдельный publisher утверждает его через approve. Конкурирующая правка текущей версии отклоняется. Полностью совпадающие записи переходят в архив. Уникальные записи и exception=true сохраняются. rollback с причиной возвращает предыдущую инструкцию и архивированные наблюдения с исходными правами.
- При obsidian=true export создаёт новый снимок Markdown для разрешённой выборки. Каталог из directory можно открыть как vault. Изменения в Obsidian не импортируются. Снимки не публикуются автоматически и не обновляются после отзыва прав. За изъятие ранее выданных копий отвечает оператор. Не передавайте в заметки секреты и полный журнал сеанса.

## Одно поручение для агента

Действие `assignment` проверяет актуальное назначение, профиль проекта, срок и состояние running. Запросите только ID адресованного сотруднику поручения. Куратор не получает тексты источников по этому действию. Ключи идемпотентности, журнал, имена инициаторов, соседние ордера, TaskService, локальные файлы и память не входят в пакет.

Режим `-prompt` принимает только action, project и id для assignment. Он печатает доверенную процедуру роли без примеров команд и отдельную строку JSON с недоверенными данными. Промпт требует черновик ответа. Профиль изоляции и полномочия проверяйте независимо от текста промпта. Сигнатуры распространённых секретов блокируют вывод, но свободный текст требует проверки до оформления ордера.

После примера сборки выше можно подготовить один исследовательский запрос без сети. Срок вычислите заново, если истёк.

```sh
office_request alice <<JSON
{"action":"issue","project":"site","id":"fact1","key":"ask-fact1","kind":"research","target":"bob","subject":"browser","expected":"Составить перечень доказательств готовности страницы","deadline":"$deadline"}
JSON
echo '{"action":"start","project":"site","id":"fact1","key":"take-fact1"}' | office_request bob
echo '{"action":"assignment","project":"site","id":"fact1"}' |
  "$root/forge-office" -dir "$root/state" -config office/example.json -actor bob -prompt
```

Следующий шаг обращается к настроенной модели. Запускайте только для разрешённого поручения с действующим сроком и согласованным бюджетом. Укажите путь к библиотеке подключений в FS_CONNECTIONS и проверенный ID в FS_ROUTE. Пример для macOS с установленным OpenCode и доступной системной изоляцией. Не отключайте изоляцию при ошибке.

```sh
go build -o "$root/forge-harness" ./cmd/forge-harness
(
  set -eu
  umask 077
  desk=$(mktemp -d)
  echo '{"action":"assignment","project":"site","id":"fact1"}' |
    "$root/forge-office" -dir "$root/state" -config office/example.json -actor bob -prompt |
    "$root/forge-harness" -isolate -dir "$desk" -db "$FS_CONNECTIONS" \
      -connection "$FS_ROUTE" -harness opencode -timeout 60s -max-calls 2
)
```

Каталог desk должен быть пустым и выделенным под текущую попытку. Оператор проверяет его содержимое и срок хранения после запуска. При отзыве поручения остановите процесс и не применяйте его вывод. Полученный текст нельзя передавать на вход CLI как команду. Оператор отдельно перечитывает show, проверяет срок, источники и полномочия. Запись результата, вердикт и публикация требуют отдельных явных решений.
