# Однопользовательский стенд на Linux

Это шаблоны для оператора, который уже подготовил отдельный профиль. Они не устанавливают OCW, не меняют его настройки и не скачивают ключи. Для нового проекта замените пример `site`, корень, правила приёмки и назначение доставки до запуска.

## Права и процессы

Выделите системную учётную запись `forge-spirits` без входа. Программы из `scripts/build.sh`, OpenCode и nats-server устанавливаются в `/opt/forge-spirits/bin`, содержимое `frontend/dist` после `npm run build` — в `/opt/forge-spirits/ui`. Для записи туда нужны права администратора. Закрытый каталог состояния `/var/lib/forge-spirits` принадлежит службе, режим 0700. Администратор владеет каталогом конфигурации `/etc/forge-spirits`. Не используйте его как рабочую копию.

| Файлы в каталоге конфигурации | Назначение |
| --- | --- |
| worker.yaml, contractor.yaml, delivery.json | [Worker с Git Contractor](../../worker/contractor.md), SQLite tasks.db, history.db и artifacts в каталоге состояния data, цепочка на базе первого коммита |
| ca.pem, worker.pem, worker.key, server.pem, server.key | Двусторонний TLS, сервер с IP SAN 127.0.0.1. Закрытые ключи доступны службе с правами 0400. Ключ CA хранится отдельно |
| roster.json, dispatch.json | [Состав](../../worker/office/example.json) и [политика офиса](../../dispatch/README.md) для проекта site. Используются coder, qa, release и staging |
| nats.conf, broker.env | NATS с JetStream на 127.0.0.1:19103 и постоянным каталогом streams. В окружении офиса FS_NATS_URL и FS_NATS_TOKEN с тем же уникальным токеном |
| providers.env | [Привязки ключей](../../gateway/README.md) и FS_EGRESS_FILE для Backend и доверенного процесса Worker. Ключи через *_FILE, отдельные файлы 0400 владельца службы |

В Worker укажите gRPC `127.0.0.1:19101` и WSS `wss://127.0.0.1:19102/internal/worker/v1/events`. В профиле Contractor укажите абсолютный путь к доверенному `forge-harness` и обязательный флаг `-isolate`. Режим `trusted` относится только к родительскому процессу, который читает библиотеку и запускает relay. Для OpenCode требуется [bubblewrap](../../worker/harness/README.md). Параметры запуска для примера

```sh
/opt/forge-spirits/bin/forge-harness -isolate -binary /opt/forge-spirits/bin/opencode \
  -instructions /etc/forge-spirits/instructions.md \
  -db /var/lib/forge-spirits/profiles.db -route coding \
  -analytics /var/lib/forge-spirits/stats.db -summary /var/lib/forge-spirits/analytics.json
```

Перечислите имена переменных привязок и FS_EGRESS_FILE в envAllow. Проверьте конфигурацию через `forge-spirits config doctor` от имени службы с тем же окружением. Создайте маршрут coding до постановки задач. Результат проверки каталога действует для одной ревизии. После включения подключения проверьте его снова.

## Закрытая панель

Создайте файлы в новом каталоге и изучите их перед установкой. Второй аргумент задаёт единственного локального владельца сокета с доступом к командам панели.

```sh
bash deploy/linux/units.sh /tmp/forge-example-units "$(id -un)"
python3 -B -m unittest discover -s deploy/linux
```

После подготовки профиля установите проверенные файлы в /etc/systemd/system с правами 0644. Выполните от имени администратора

```sh
systemctl daemon-reload
systemctl enable --now forge-spirits-panel.socket forge-spirits-panel.service \
  forge-spirits-broker.service forge-spirits-office.service forge-spirits-worker.service
```

Владелец сокета проверяет состояние через

```sh
curl -fsS --max-time 5 --unix-socket /run/forge-spirits-panel.sock \
  http://127.0.0.1:19090/api/v1/workers
```

Backend получает от systemd один Unix-сокет 0600. Опция `-listen` задаёт ожидаемый Host и Origin. При отсутствии дескриптора процесс завершается. На сервере порт панели не открывается. Если администратор разрешил SSH streamlocal forwarding для учётной записи и ключа, на доверенном однопользовательском клиенте можно открыть временный доступ

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:19090:/run/forge-spirits-panel.sock USER@HOST
```

Проверьте фактический ответ браузера на http://127.0.0.1:19090/. При запрете перенаправления этот способ недоступен. Не публикуйте локальный режим за общим прокси.

## Xray и поиск

Сценарий `xray-profile.py` читает доверенную локальную конфигурацию и переносит один исходящий VLESS с TLS. Создаёт новый секретный JSON с SOCKS5 и HTTP CONNECT, первым выходом blackhole и точным списком имён на порту 443. Входы слушают внутри отдельной сети контейнера. Используйте отдельную сеть, доступную только этому модулю и доверенному SearXNG. Опубликуйте порты только на loopback доверенного хоста. Другие локальные пользователи хоста тоже могут использовать эти порты. Исключите недоверенные процессы из хостовой сети.

```sh
umask 077
python3 deploy/linux/xray-profile.py "$SOURCE" "$NEW_PRIVATE_PROFILE"
```

Смонтируйте новый файл только для чтения в проверенный образ Xray, доступный непривилегированному UID. Соответствие портов для [политики шлюза](../../gateway/EGRESS.md) — 127.0.0.1:19080 на 1080 и 127.0.0.1:19081 на 8118. При смене исходного секрета подготовьте новый снимок и замените только экземпляр Forge. Проверьте каталог через каждую схему и отказ для адреса вне списка. Не помещайте созданный JSON в Git, журналы или образы.

Для [исследований](../../research/README.md) используйте отдельный SearXNG с JSON на 127.0.0.1:19088. Задайте исходящий прокси `outgoing.proxies.all://` со значением `[http://forge-spirits-xray:8118]`. Выберите только разрешённые движки. Для англоязычной Wikipedia задайте `search.default_lang` равным en и `display_type: [list]`. В изолированной сети Docker без публикации порта нужен локальный адаптер к порту 8080 контейнера. Ограничивайте запросы публичными темами из плана. При повторе исходного ордера сверяйте квитанцию.

## Приёмка

Пример проверки предназначен для ветки work в тестовом bare-репозитории, двух заданий на создание hourly.json и daily.json с единственным полем everySeconds для часа и суток. Запустите от имени оператора, которому доступны и репозиторий, и сокет.

```sh
python3 deploy/linux/check-chain.py "$BARE" "$BASE_COMMIT" "$FIRST_ID" "$SECOND_ID"
```

Проверяются зависимость, Git, два финальных отчёта, содержимое файлов, квитанции и скачанные пакеты. Проверка не переводит карточки между состояниями. Если попытка оборвалась, до нового запуска проверьте рабочую копию, историю инструментов, состояние получателя и журнал доставки. Не удаляйте неопределённые операции.

## Размер контекста локальной модели

На стенде с установленной qwen3:8b создали отдельное имя в локальной Ollama. Следующий пример требует свободного имени и меняет библиотеку локального сервера. Исходная модель остаётся доступной.

```sh
cat > Modelfile.forge <<'MODEL'
FROM qwen3:8b
PARAMETER num_ctx 12288
PARAMETER temperature 0.1
PARAMETER num_predict 1024
MODEL
ollama create forge-spirits-tools:8b -f Modelfile.forge
curl -fsS --max-time 360 http://127.0.0.1:11434/api/generate \
  -d '{"model":"forge-spirits-tools:8b","stream":false,"keep_alive":"15m"}'
curl -fsS --max-time 5 http://127.0.0.1:11434/api/ps
```

Команда без промпта загружает модель. Проверьте context_length после реального обращения через /v1. При разовом переопределении размера контекста на этапе загрузки следующая сессия может снова получить значение по умолчанию. На стенде имя forge-spirits-tools:8b привязано к OpenAI Chat на http://127.0.0.1:11434/v1. Сессия OpenCode ограничена шестью вызовами и 420 секундами. Время доверенного Contractor составляет 480 секунд. На другой машине подберите бюджет под доступную память и время обработки системного промпта. Бюджет на один вызов шлюза составляет пять минут.

Сначала создайте пустой проект со своей историей и отдельным bare-репозиторием. Используйте проверяющую программу вне проекта. В кабинете задайте две задачи по очереди, заполнив название и критерии. Для второй выберите зависимость от первой.

| Название | Критерии |
| --- | --- |
| Create hourly.json for a one hour schedule | Create hourly.json only. Use the write tool in the assigned checkout. File must contain only a JSON object with one key everySeconds and an integer value computed from the requested interval in hours. No other changes. Finish after writing. |
| Add daily.json for a 24 hour schedule | Preserve hourly.json. Create daily.json only. Use the write tool in the assigned checkout. File must contain only a JSON object with one key everySeconds and an integer value computed from the requested interval in hours. No other changes. Finish after writing. |

Нажмите «В очередь» на каждой карточке. После первой подтверждённой доставки проверьте, что вторая задача стартовала без вмешательства. Для проверки используйте команду check-chain.py выше. Не повторяйте испытание на уже изменённой ветке с прежним базовым коммитом.

## Частный HTTPS для одного Mac

На Linux можно добавить отдельный Unix-сокет root для Tailscale Serve. Локальный сокет оператора продолжает работать по прежним правилам. Доступ даёт все права оператора панели. Разрешайте только доверенное устройство. Проверьте владельца Mac, его стабильный идентификатор узла (поле Self.ID в `tailscale status --json` на Mac), имя сервера в tailnet и свободный порт. В примере порт 9443. Узлы должны видеть друг друга, сервер должен поддерживать HTTPS в tailnet. Запишите значения в переменные текущей оболочки и сгенерируйте файлы.

```sh
FS_ACCESS_HOST="${SERVER_FQDN}:9443" FS_ACCESS_NODE="$MAC_STABLE_ID" \
  bash deploy/linux/units.sh /tmp/forge-private "$SSH_USER"
```

Сверьте основной unit с установленным. На уже подготовленном стенде с совместимым Backend установите из нового каталога только forge-spirits-access.socket и forge-spirits-panel.service.d/10-access.conf с сохранением вложенности. Перед перезапуском проверьте отсутствие активных задач. От администратора выполните

```sh
systemctl daemon-reload
systemctl enable --now forge-spirits-access.socket
systemctl restart forge-spirits-panel.service
tailscale serve --bg --yes --https=9443 unix:/run/forge-spirits-access.sock
tailscale serve status
```

Проверьте с Mac адрес `https://<имя-сервера-в-tailnet>:9443/`, обновление событий и скачивание пакета. Для запроса с посторонним Origin ожидается 403. Backend сверяет единственный адрес отправителя через локальный whois, идентификатор устройства, логин и HTTPS-хост. Заголовки принимает только через отдельный Unix-сокет 0600 владельца root. Не открывайте TCP-порт Backend и не подключайте Funnel. При отказе whois доступ закрывается. Для отзыва через Serve используйте `tailscale serve --https=9443 off`. Для завершения уже открытых сессий удалите установленный drop-in, выполните daemon-reload, остановите дополнительный сокет и перезапустите панель с исходным unit. Не сбрасывайте другие маршруты Serve.

## Исследования и повторная проверка

Дополнительная служба forge-spirits-research.service использует тот же проект, офис и broker.env. Подготовьте [план и состав](../../research/README.md) в plan.json и research-roster.json с правами 0400 владельца службы в /etc/forge-spirits. Согласуйте роли с основным составом. После установки unit выполните `systemctl daemon-reload` и `systemctl enable --now forge-spirits-research.service`. Для проверки достаточно выдать один ордер по разрешённой теме и сверить историю через show. Ручной запуск обработчика при этом не нужен.

При появлении третьей задачи с weekly.json передайте `--third "$THIRD_ID"` в check-chain.py. Для старого результата на продвинувшейся ветке используйте `--tip "$LAST_COMMIT"`. Проверка принимает только полный SHA с основной линии родителей ветки work. Запускайте с правами чтения Git и доступа к закрытому сокету.

## Репозитории из кабинета

Для приватного однопользовательского стенда с локальным TaskService на SQLite нужны forge-backend-shared, forge-spirits, forge-dispatch, forge-harness, forge-verify, OpenCode, Git, Python 3 и bwrap. Соберите бинарники через scripts/build.sh. Проверьте [условия изоляции приёмки](../../worker/cmd/forge-verify/README.md). На диске оставьте запас под копии, историю задач и bare-репозитории.

1. Подготовьте закрытый каталог `/var/lib/forge-spirits/projects` с режимом 0700 и владельцем forge-spirits. Разместите адаптированную [политику](repositories.example.json) в `/etc/forge-spirits/repositories.json` для чтения службой. Изменять её должен только администратор. Уберите неиспользуемые псевдонимы, укажите установленные программы и существующие инструкции. В библиотеке подключений сохраните маршрут OpenCode из списка routes. Все имена envAllow должны быть определены в среде panel и worker. Передавайте пути к закрытым файлам ключей. Для облака проверьте FS_EGRESS_FILE и каталог через Xray.
2. Выполните `FS_ENABLE_PROJECTS=1 bash deploy/linux/units.sh /tmp/forge-projects "$SSH_USER"`. Установите три файла 20-projects.conf с сохранением вложенности в /etc/systemd/system. Существующий доступ с Mac через 10-access.conf сохраняется. Когда нет активных задач, выполните `systemctl daemon-reload` и перезапустите forge-spirits-panel, forge-spirits-office и forge-spirits-worker. Для следующих подключений перезапуск не нужен.
3. Откройте «Репозитории», задайте новый ID, полный HTTPS-адрес публичного Git-репозитория на разрешённом хосте или имя вида `local:example`, точное имя ветки, среду, маршрут, тайм-аут от 30 до 900 секунд и проверку. На запуск harness отводится указанный срок за вычетом 10 секунд, в пределах лимита маршрута. Перечислите разрешённые для изменения файлы по одному на строку. Сверьте SHA. Перейдите к задачам выбранного проекта.
4. Для json, text, python-syntax и python-unittest проверяются указанные файлы. Именованная проверка из suites запускает заранее указанные в политике файлы test_*.py из исходного дерева. Изменение самих контрольных файлов запрещено. Пример linux-units предназначен для Forge Spirits. Проверяйте состав контрольных тестов и полезность результата отдельно.
5. Сверьте отчёт, квитанцию merge и вершину `/var/lib/forge-spirits/projects/<id>/work.git` в ветке work. Исходный сервер доступен только на чтение. Результат можно скачать из отчёта. Для другого снимка или настроек создайте новый профиль с новым ID. Для отключения остановите приём новых задач, дождитесь завершения доставок и сохраните данные. Снимите три drop-in и перезапустите службы. Карточки останутся в TaskService.

Профиль получает доступ к содержимому проекта. Подключайте проверенные деревья без секретов, допустимые для выбранного провайдера модели. В адресах запрещены учётные данные, параметры и перенаправления. Допускаются только обычные файлы и дерево до 128 МиБ после fetch. Для unittest действует меньший предел копии в 64 МиБ. Большие проекты и подмодули требуют отдельной подготовки. Политика не позволяет задавать из браузера команды оболочки, произвольные локальные пути и ключи.
