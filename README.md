# Автономный OpenCode Worker

Независимый сервис для Ubuntu с systemd/cgroups v2 и Node 24+. Не использует код, очередь, runtime или каталоги
Minecraft Stand. Управление и исполнение находятся в разных systemd units: перезапуск API не прерывает агента.
Постоянные данные — SQLite, логи и артефакты на диске. npm-зависимостей у самого worker нет.
Остановка контроллера и границы её проверки описаны в [controller shutdown](docs/controller-shutdown.md).

Репозиторий воркера — отдельный проект [opencode-worker](https://github.com/Jason1258t/opencode-worker); этот файл —
его README. Пути ниже — от корня репозитория воркера. Код воркера, проверки и выпуск ведутся только здесь; tfc-plans содержит интеграцию через API.

## Разработка

Для изменений создавайте отдельный worktree от актуального `main`; основная копия остаётся на `main`.
В worktree выполните `npm ci`: зависимости нужны только для разработки, установленный сервис их не использует.
Код и документация меняются вместе. Перед сдачей выполните `npm run format`, затем `npm run check` под Node 24.
Проверка включает lint, формат, выбор модели, контракты очереди и статическую проверку дистрибутива;
тот же набор запускает GitHub Actions для push и pull request. Lint не допускает ошибок и роста
существующих предупреждений (бюджет — 9).

Сначала влейте актуальный `main` в ветку worktree и повторите проверки, затем закоммитьте изменения,
слейте проверенную ветку в чистый `main` и отправьте его в origin. Установка на хосте — отдельный шаг
по разделу «Безопасное обновление»: изменение исходников не обновляет работающий сервис.
Не редактируйте `/opt/opencode-worker` вручную и не перезапускайте собственную активную попытку.
Docker-проверка: `bash run-test-worker.sh build` использует корень этого репозитория как контекст сборки.

### Статистика наблюдений

Авторизованный `GET /stats` читает заполненные локальные события, а не прогресс задачи. Пустой массив значит,
что наблюдений нет. Группы `session`, `physical-call`, `sdk-step`, `legacy` показываются раздельно, с числом образцов и
явным `unknown`; проба провайдера не привязывается к работающей задаче. Токены и успешный вызов не означают
проверку, доставку или приёмку результата. Оценка качества не используется для маршрутизации.

Новые записи используют подтверждённый ключ физического вызова либо ключ пары «попытка / сессия». Событие и
outbox записываются одной транзакцией только для явно согласованной доставки. По умолчанию данные остаются локально. Фоновая отправка не читает и не
повторяет исторические строки без отдельной сверки. Отсутствие получателя не мешает локальной статистике.

## Установка

Установка: `sudo bash install.sh` — установщик сам клонирует репозиторий воркера (`OCW_WORKER_REPO`, по умолчанию
`https://github.com/Jason1258t/opencode-worker.git`) и раскладывает код в `/opt/opencode-worker`. Установка создаёт
пользователя `ocworker`, runtime `/opt/ocw-tools`, состояние `/var/lib/ocworker/control`, home
`/var/lib/ocworker/agent`. Клоны рабочих проектов и `pullProject` задаёт владелец в `config.json` (`projects`) —
установщик проекты не клонирует. Включает linger и user service `ocw`. Для выделенного пользователя делегирует
cpu/io/memory/pids; конфиги стенда, Ollama, Docker, AutoLab и разделы дисков не меняет. Требуется доступ к npm и GitHub.

Первичная установка, безопасное обновление (`update.sh`) и самообновление вызывают `setup-tools.sh --install`: ставят только недостающие
базовые пакеты из настроенных репозиториев Ubuntu, без общего upgrade. Проверка без изменений:
`bash /opt/opencode-worker/setup-tools.sh --check`.
Набор включает Git/SSH, curl/wget и CA, ZIP/tar/gzip/bzip2/xz/zstd/7z, ripgrep/jq, patch/diff/file/rsync,
timeout/flock, GCC/G++/make/pkg-config, Python с venv/pip и ShellCheck; точный список — в `setup-tools.sh`.
Дополнительные пакеты задаются в `tools.json` рядом со скриптом (или в файле из `OCW_TOOLS_CONFIG`):
`{"packages": ["htop", {"package": "fd-find", "command": "fdfind"}]}` — устанавливаются тем же скриптом,
пропускаются, если команда уже есть в PATH; `--check` только отчитывается. Пример — `tools.example.json`.
Node 24+, JDK и закреплённые npm CLI настраиваются отдельно.

Недостающую утилиту агент сначала ищет в PATH и зависимостях проекта, затем может установить из официального
источника с закреплённой версией в собственный HOME без root. Допустим безопасный временный аналог с сохранением
смысла проверки. Системная установка и оставшееся ограничение оформляются связанной dev-задачей с пакетом,
источником, командами установки и проверки. Ради утилиты нельзя ослаблять изоляцию или менять чужие службы.

Секреты и файлы настройки с правами 0600:

- `agent/.config/ocw/config.json`: адрес, случайный token, projects (allowlist), модель, лимиты; при включённом
  втором слоте может содержать прежнее поле `freellmapiKey` (для совместимости, новый ключ лучше хранить в worker.env);
- `agent/.config/tfc/worker.env`: `TFC_PACK_URL`, `TFC_PACK_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`,
  `TFC_FIRESTORE_KEY`, `TFC_HOSTING_KEY`, при втором слоте — `FREELLMAPI_API_KEY` и при необходимости PATH.
  Формат `KEY=value`, без shell expansion;
- `agent/.config/tfc/mcp-firestore.json`: ключ для работы MCP с Firestore;
- `agent/.config/tfc/site-deploy.json`: отдельный service account с Firebase Hosting Admin для деплоя сайта;
- `agent/.local/share/opencode/opencode.db`: учётные данные OpenCode 2, ключ NVIDIA вводится владельцем через CLI;
- `agent/.ssh/`: Git deploy-ключи — по одному на репозиторий, с записью в свой, — и `config` с алиасом на каждый
  ([схема ключей](#схема-ключей));
- `projects/<проект>/.env.local`: настройки сборки сайта.

Подпись автономного исполнителя в трекере задаёт `agentName` в `config.json` (по умолчанию `OCWorker`).
Очередь и runner используют одно имя; runner передаёт его инструментам как `TFC_AGENT_NICK` и `OCW_AGENT_NAME`.
Интеграция проекта с MCP должна предпочитать `OCW_AGENT_NAME` явно заданному в MCP `TFC_AGENT_NICK`, чтобы
настройка ручной сессии OpenCode не меняла подпись воркера. Исторические записи сохраняют прежнего автора.
Меняйте имя между попытками: текущая попытка и её исполнитель должны завершиться с одной подписью.

Ключ NVIDIA вводится без аргумента с секретом и без записи в историю shell:

```bash
sudo -H -u ocworker sh -c 'cd "$HOME" && exec /opt/ocw-tools/bin/opencode auth login nvidia --standalone --method key'
```

После подключения worker обнаружит учётные данные автоматически (до 30 секунд). Модель определяется по
актуальному каталогу NVIDIA (`GET /v1/models`): worker выбирает доступную модель, проверяет её контрольным
запросом и записывает выбор в `config.json` и в список моделей глобального OpenCode config. Без `modelTier` настроенную модель,
которая в каталоге ещё есть, worker не трогает. Пример параметров — `config.example.json`.

### Доступность моделей

Отдельно от подбора worker ведёт таблицу доступности моделей политики (тирлист `model-tiers.mjs`): по каталогам
провайдеров (NVIDIA всегда, FreeLLMAPI — при наличии ключа) и контрольным запросом к каждой модели. Статусы:
`available` (есть в каталоге и отвечает), `unavailable` (есть в каталоге, но не ответила), `unverified`
(не проверена или проверка устарела), `disabled` (слот выключен или нет ключа), `unsupported` (нет ни в одном
каталоге). Результат кэшируется на `modelAvailabilityTtlMs` (12–24 ч), лимит проб за проход —
`modelAvailabilityProbeLimit`, общий дедлайн — `modelAvailabilityDeadlineMs`. Таблица видна в `/status`,
`GET /model`, снимке воркера (`availability`, а также `models` с полем `status` и `reason`) и на сайте: там
показано, что каталог реально предлагает и что отвечает, а не только выбранную подбором модель. Отдельно
публикуется сводка каталогов (`availability.catalog`): сколько моделей и от каких владельцев/агрегаторов
предлагает каждый провайдер (`owners` — плоский объект «владелец: сколько моделей»: сервер сборки обрезает
снимок по глубине 5, и вложенный массив объектов там терялся бы). Проверка только читает каталог и делает
контрольные запросы — задачу не запускает и выбор модели не меняет.
В `worker.env` `TFC_HOSTING_KEY` указывает на `site-deploy.json`, а `TFC_FIRESTORE_KEY` — на
`mcp-firestore.json`. Hosting и аренда выпуска в Firestore используют каждый свой ключ;
`GOOGLE_APPLICATION_CREDENTIALS` остаётся общим запасным ключом для скриптов.

Для управления user manager от администратора:

```bash
worker_uid=$(id -u ocworker)
sudo -u ocworker env XDG_RUNTIME_DIR=/run/user/$worker_uid \
  DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$worker_uid/bus systemctl --user status ocw
```

HTTP слушает только `127.0.0.1:8790`; можно настроить IPv4 Tailscale. Не публиковать API в интернет.
Авторизация Bearer, браузерные Origin запросы отклоняются. Открытый CORS отсутствует. CLI по SSH использует
`/home/master/.config/ocw/client.json`; удалённый клиент — свой файл с url/token (0600) или `OCW_URL`/`OCW_TOKEN`.
Для доступа с компьютера по умолчанию нужен SSH tunnel `ssh -L 8790:127.0.0.1:8790 master@home-server`.

## Доступ к GitHub

Перед `npm ci` основной копии и запуском агента заполняются все подмодули из `.gitmodules`, включая вложенные.
Это относится к `tools`, `server`, `cli`, `scripts`, `packages/core` и другим объявленным путям; `scripts` нужен
уже для npm prepare. При подготовке нового worktree каждый подмодуль использует объекты соответствующей папки
основной копии через `--reference --dissociate`: история не скачивается повторно, а клон остаётся независимым.
Продолжение попытки сохраняет HEAD и правки уже заполненных модулей, инициализируя отсутствующие. Подготовка
не удаляет чужие ignored/untracked файлы и не применяет `--force`. Перед сменой pin заполненного модуля
сравниваются пути целевого tree и локальных ignored/untracked файлов: пересечение останавливает подготовку
до checkout. Конфликтующий файл или каталог хозяин сначала сохраняет вне checkout. Обновление сабмодуля ограничено
10 минутами; обычные Git-команды — двумя. Стадия `git/submodule` в журнале показывает начало и конец подготовки.
На Linux и macOS таймаут команды посылает `SIGTERM` всей её группе процессов, через секунду — `SIGKILL`.
Дочерние `clone`, `ssh` и `index-pack` не удерживают очередь после завершения команды; ошибка явно сообщает таймаут.

Агент пушит deploy-ключами из `agent/.ssh/`: на каждый репозиторий свой ключ, и его выбирает блок-алиас в
`agent/.ssh/config` ([схема ключей](#схема-ключей)). Runner передаёт
`GIT_SSH_COMMAND="ssh -F <agentHome>/.ssh/config -o BatchMode=yes -o StrictHostKeyChecking=yes"`. `-F` отключает
чтение системного `/etc/ssh/ssh_config`, а он в песочнице агента (`PrivateUsers=yes`) отвергается по владельцу.
Поэтому **ручная** проверка `ssh -T git@github.com` внутри песочницы падает с
`Bad owner or permissions on /etc/ssh/ssh_config.d/…` — это не отсутствие доступа. Проверять нужно так же, как git —
с `-F` и опциями раннера ([проверка доступа](#проверка-доступа)).

Перед запуском агента runner проверяет запись в origin — стадия `git/write-access` в журнале попытки: такой же
`push --dry-run --no-verify` из основной копии и всех её подмодулей рекурсивно, окружением попытки (тот же `GIT_SSH_COMMAND`), таймаут
20 с на репозиторий, один раз на запуск, при продолжении сессии — тоже.
Объявленный, но неподготовленный подмодуль блокирует запуск до агента: его нельзя молча исключить из проверки. Чтение публичного репозитория проходит с любым
ключом GitHub, поэтому без этой проверки отказ «Permission … denied to deploy key» виден только на сдаче — после часов
работы агента. Отказ прав или сломанный ssh-конфиг (нет блока `Host`, неизвестный ключ хоста, ключ не читается)
останавливает попытку до агента и ставит очередь на паузу: в причине — какой репозиторий, с каким remote и что ответил
сервер; задачи остаются в очереди, лимит попыток не расходуется, после исправления — `ocw resume`. Сбой связи и
таймаут — не отсутствие записи: обычные повтор и ожидание сети.

Сбой сдачи «main отвергнут (non-fast-forward)» — не про доступ: пока шли проверки, кто-то слил в `origin/main`;
`ship` в этом случае возвращает локальный `main` к прежнему состоянию, и сдачу повторяют поверх свежего `main`.

### Схема ключей

Восемь отдельных deploy-ключей, по одному на репозиторий, у всех право записи; каждому — свой блок-алиас в `agent/.ssh/config`:

- `github.com` — tfc-plans, ключ `id_ed25519`: сдача задач; remote основной копии `git@github.com:Jason1258t/tfc-plans.git`.
- `github-addons` — tfc-addons, ключ `id_ed25519_addons`: пуш `tools`; remote сабмодуля — `git@github-addons:Jason1258t/tfc-addons.git`.
  `url.insteadOf` в `agent/.gitconfig` подставляет алиас вместо remote сабмодуля — и https, и `git@github.com:` —
  поэтому пуш в tools работает во всех клонах и ворктри, включая новые.
- `github-stand` — minecraft-stand, ключ `id_ed25519_stand`; remote клона стенда — `git@github-stand:Jason1258t/minecraft-stand.git`.
- `github-worker` — opencode-worker, репозиторий воркера, ключ `id_ed25519_opencode-worker`; remote клона для записи — `git@github-worker:Jason1258t/opencode-worker.git`.
- `github-tfc-server`, `github-tfc-cli`, `github-tfc-scripts`, `github-tfc-core` — соответствующие репозитории пакетов;
  ключи `id_ed25519_tfc-server`, `id_ed25519_tfc-cli`, `id_ed25519_tfc-scripts`, `id_ed25519_tfc-core`.
  Для каждого — свой GitHub deploy key с записью и точечные `url.insteadOf` для HTTPS и `git@github.com:` URL этого
  репозитория. `.gitmodules` остаётся переносимым, а git в HOME воркера выбирает нужный SSH-алиас.

`GIT_CONFIG_GLOBAL` в окружении менеджера ocw не задавать (`systemctl --user set-environment`): попытки его
наследуют, клон `tools` на стороне runner перепишется в алиас без агентского ssh-конфига и зависнет на подтверждении
хоста — runner снимет его по таймауту («git: SIGTERM: Cloning into …/tools»). Агенту хватает конфигов в HOME; если
переменная попала в менеджер — `systemctl --user unset-environment GIT_CONFIG_GLOBAL`.

Базовые блоки файла (пути ключей — от `agentHome`, по умолчанию `/var/lib/ocworker/agent`):

```sshconfig
# tfc-plans — запись (сдача задач)
Host github.com
  HostName github.com
  User git
  IdentityFile /var/lib/ocworker/agent/.ssh/id_ed25519
  IdentitiesOnly yes

# tfc-addons — запись (пуш tools); алиас подставляет url.insteadOf из ~/.gitconfig
Host github-addons
  HostName github.com
  HostKeyAlias github.com
  User git
  IdentityFile /var/lib/ocworker/agent/.ssh/id_ed25519_addons
  IdentitiesOnly yes

# minecraft-stand — remote клона стенда: git@github-stand:Jason1258t/minecraft-stand.git
Host github-stand
  HostName github.com
  HostKeyAlias github.com
  User git
  IdentityFile /var/lib/ocworker/agent/.ssh/id_ed25519_stand
  IdentitiesOnly yes

# opencode-worker — репозиторий воркера; remote для записи: git@github-worker:Jason1258t/opencode-worker.git
Host github-worker
  HostName github.com
  HostKeyAlias github.com
  User git
  IdentityFile /var/lib/ocworker/agent/.ssh/id_ed25519_opencode-worker
  IdentitiesOnly yes
```

Для каждого из четырёх репозиториев пакетов дополнительно добавляют отдельный блок по этому образцу
(для cli/scripts/core заменяют суффикс server и имя файла ключа):

```sshconfig
Host github-tfc-server
  HostName github.com
  HostKeyAlias github.com
  User git
  IdentityFile /var/lib/ocworker/agent/.ssh/id_ed25519_tfc-server
  IdentitiesOnly yes
```

Перенаправления задают **от пользователя ocworker**, сохраняя прежний gitconfig:

```bash
for repo in tfc-server tfc-cli tfc-scripts tfc-core; do
  git config --global --add "url.git@github-$repo:Jason1258t/$repo.git.insteadOf" "https://github.com/Jason1258t/$repo.git"
  git config --global --add "url.git@github-$repo:Jason1258t/$repo.git.insteadOf" "git@github.com:Jason1258t/$repo.git"
done
```

Алиас — то же подключение к `github.com` другим ключом. `HostName github.com` ведёт на GitHub, и под этим именем
(`HostKeyAlias github.com` задаёт его явно) ключ сервера ищется в `agent/.ssh/known_hosts` — запись `github.com` одна
на все алиасы. Алиас без такого блока для ssh — не GitHub: подключение падает до аутентификации
(`No ED25519 host key is known for github-addons` или `Could not resolve hostname github-addons`) на клоне `tools`, ещё
до запуска агента. Проверяют блок алиаса, прежде чем менять ключи или искать сетевую проблему.

В каждом блоке один ключ: GitHub принимает первый предложенный ключ раньше, чем узнаёт репозиторий, и дальше решает
только его права. Поэтому запасной `IdentityFile` в блоке `github.com` не срабатывает — для чужого репозитория
отвечает `ERROR: Permission to Jason1258t/<репозиторий>.git denied to deploy key`, до второго ключа дело не доходит, —
а второй блок `Host github.com` с чужим ключом (выше блока tfc-plans или вместо него) ломает сдачу задач. Другому
репозиторию — свой алиас.

Блоки в `agent/.ssh/config` только **добавляют**; файл не заменяют и не пересоздают. Образец выше — эта установка: в
другом файле бывают блоки, которых в нём нет, и замена файла их стирает — без блока алиаса попытки падают до агента,
без ключа tfc-plans не сдаётся ни одна задача. Новый ключ — новый блок `Host <алиас>` с `HostName github.com`,
`HostKeyAlias github.com`, `User git`, одним `IdentityFile` и `IdentitiesOnly yes`; remote клона — `git@<алиас>:…`.
После любого изменения файла или ключей — [проверка доступа](#проверка-доступа), и только затем задачи в очередь.

### Проверка доступа

Проверяют от учётной записи воркера, с опциями раннера: после установки, после любого изменения `agent/.ssh/config`
или ключей и перед тем, как возвращать задачи в очередь. Первый шаг — каждый алиас отвечает ключом своего
репозитория. Код возврата 1 — норма: GitHub не даёт shell.

```bash
for host in github.com github-addons github-stand github-worker github-tfc-server github-tfc-cli github-tfc-scripts github-tfc-core; do
  ssh -F "$HOME/.ssh/config" -o BatchMode=yes -o StrictHostKeyChecking=yes -T "git@$host"
done
```

Ждут, по порядку алиасов, `Hi Jason1258t/tfc-plans!`, `Hi Jason1258t/tfc-addons!`, `Hi Jason1258t/minecraft-stand!`,
`Hi Jason1258t/opencode-worker!`, затем `Hi Jason1258t/tfc-server!`, `Hi Jason1258t/tfc-cli!`,
`Hi Jason1258t/tfc-scripts!`, `Hi Jason1258t/tfc-core!`. Другой репозиторий в строке — алиас ведёт чужим ключом; на `github.com` это значит,
что ключ tfc-plans перекрыт или снят, и сдача задач будет отвергнута.

Второй шаг — право записи. `ssh -T`, клон и `ls-remote` его не доказывают: публичные репозитории читаются любым
ключом, признанным GitHub. Dry-run ничего не отправляет и ветку не создаёт, но открывает канал записи receive-pack.
`--no-verify` здесь пропускает локальный `pre-push`, чтобы проверка доступа не запускала сборку и остальные проверки.
Назначение — новая ветка: отставшая копия иначе получает «[rejected] … (fetch first)» при пуше в `main`.
Команды выполняют с тем же окружением SSH, что использует runner:

```bash
export GIT_SSH_COMMAND="ssh -F $HOME/.ssh/config -o BatchMode=yes -o StrictHostKeyChecking=yes"
git -C /var/lib/ocworker/projects/tfc-plans push --dry-run --no-verify origin HEAD:refs/heads/ocw-write-check
git -C /var/lib/ocworker/projects/tfc-plans/tools push --dry-run --no-verify origin HEAD:refs/heads/ocw-write-check
```

Обе команды должны закончиться с кодом 0 и показать `[new branch]` (ветка при dry-run не создаётся).
Если `ocw-write-check` уже существует, выбирают другое свободное имя. Ключ без права записи получает
`ERROR: Permission to Jason1258t/<репозиторий>.git denied to deploy key`, даже когда пушить нечего.
Для minecraft-stand тот же dry-run выполняют из клона `/var/lib/ocworker/agent/projects/minecraft-stand`;
для репозитория воркера — из клона с remote `git@github-worker:Jason1258t/opencode-worker.git`.

## Обновление

На `home-server` обновление выполняется установщиком воркера из репозитория opencode-worker, закреплённого на нужном
коммите. Подключиться: `ssh master@home-server`. Нужны sudo и доступ к GitHub/npm. В команде ниже заменить
`<полный SHA коммита>` на SHA выпуска, уже влитого в `main` репозитория opencode-worker:

```bash
(
  set -euo pipefail
  worker_revision='<полный SHA коммита>'
  worker_source=$(mktemp -d /tmp/ocw-update.XXXXXX)
  git clone https://github.com/Jason1258t/opencode-worker.git "$worker_source"
  git -C "$worker_source" checkout --detach "$worker_revision"
  worker_revision=$(git -C "$worker_source" rev-parse HEAD)
  sudo bash "$worker_source/install.sh"

  worker_uid=$(id -u ocworker)
  worker_systemctl() {
    sudo -u ocworker env XDG_RUNTIME_DIR=/run/user/$worker_uid \
      DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$worker_uid/bus systemctl --user "$@"
  }
  worker_systemctl restart ocw
  worker_systemctl --no-pager status ocw
  cat /opt/opencode-worker/REVISION
  test "$(cat /opt/opencode-worker/REVISION)" = "$worker_revision"
  ocw status
  ocw model
  sudo -u ocworker env XDG_RUNTIME_DIR=/run/user/$worker_uid \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$worker_uid/bus \
    journalctl --user -u ocw -n 50 --no-pager
  rm -rf -- "$worker_source"
)
```

Повторная установка сохраняет существующие `worker.env` (включая прокси), `config.json`, глобальный конфиг
OpenCode и ключ NVIDIA в его базе учётных данных. Очередь, логи, рабочие клоны и сетевые drop-in/обёртки
не удаляются. Установщик перезаписывает код и основной `ocw.service`, перечитывает units, но `enable --now`
не перезапускает уже работающую службу — поэтому после установки нужен явный `restart ocw` от `ocworker`.
Исполнение агента находится в отдельном unit: рестарт API не останавливает текущую попытку.

Успешное обновление: `ocw` активен, `/opt/opencode-worker/REVISION` совпадает с выбранным полным SHA,
`ocw status` и `ocw model` отвечают, в свежем журнале нет ошибок запуска. Если команда завершилась с ошибкой,
временный клон остаётся в `/tmp/ocw-update.*` для разбора; удалить его после устранения причины.

### Безопасное обновление (`update.sh`)

Для повторяемых обновлений используйте `update.sh` — он делает то же, что ручная
процедура выше, но безопасно: бэкап кода и SQLite, паузу с сохранением исходного состояния, замену
каталога кода на той же файловой системе, перезапуск только API, bounded ожидание готовности, проверку версии и rollback при сбое.
Агент root не получает: скрипт запускается владельцем установки (`sudo bash update.sh ...`) или привилегированной
службой `ocw-updater` — задание через сокет (см. «Самообновление воркера» ниже).

```bash
sudo bash update.sh --revision <полный SHA коммита в main opencode-worker> [--timeout 60]
```

- `--revision SHA` — обязателен, полный 40-значный SHA выпуска, уже влитого в `main` репозитория opencode-worker.
- `--repo-url URL` — репозиторий воркера (по умолчанию `OCW_WORKER_REPO` или
  `https://github.com/Jason1258t/opencode-worker.git`); скрипт клонирует его сам и берёт код из корня клона.
- `--dry-run` — только проверка (репозиторий, SHA, состояние API), без изменений.
- `--timeout СЕК` — bounded ожидание готовности API после рестарта (по умолчанию 60 с).
- `--code-dir`, `--control-dir`, `--worker-user`, `--worker-home`, `--token-file` — переопределение путей.
- `--api-url URL` — адрес API (по умолчанию переменная `API_URL`, иначе `http://127.0.0.1:8790`). Если `host` в
  `config.json` — адрес Tailscale, адрес обязателен: без него скрипт не находит API и останавливается до замены кода.

Что делает скрипт:

1. запоминает исходную паузу и запрашивает приостановку новых задач;
2. бэкап каталога кода (`/opt/opencode-worker`) и SQLite состояния (`/var/lib/ocworker/control`) в
   `/var/lib/ocw-updater/backups/update-<timestamp>/`;
3. клонирует репозиторий opencode-worker (`--repo-url`/`OCW_WORKER_REPO`), закрепляет указанный SHA, копирует код
   службы из корня клона в отдельный каталог;
4. атомарно заменяет каталог кода (`mv` на одной файловой системе);
5. перезапускает только API (`systemctl --user restart ocw` от `ocworker`) — выполнение агента в отдельном
   unit не прерывается, активная попытка продолжает работу;
6. bounded ожидает готовности API (`/status` с таймаутом, не мгновенный `fetch failed`);
7. проверяет, что `/opt/opencode-worker/REVISION` совпадает с ожидаемым SHA;
8. снимает установленную скриптом паузу по правилам выбранного режима;
9. пишет SHA manifest обновления в `/var/lib/ocw-updater/updates/update-<timestamp>.json`;
10. при ошибке, явном выходе или SIGTERM/SIGINT возвращает прежний каталог кода, ждёт готовности API
    и применяет те же правила снятия паузы. При отказе проверьте состояние вручную.

Очередь сохраняется в живой SQLite: обновление кода не меняет схему и при откате не перезаписывает базу,
чтобы не потерять результаты продолжающейся попытки. Согласованный онлайн-снимок SQLite (`VACUUM INTO`)
остаётся для ручного восстановления. Блокировка запрещает параллельное обновление того же каталога состояния;
неизвестное состояние паузы останавливает операцию до замены кода. Нужны Linux Bash 4.4+, `flock`, Node 24 и root.

### Команда `ocw admin update`

Команда запускается владельцем установки вне `ocw.service` (из SSH/терминала), через общий модуль `update.mjs`:

```bash
ocw admin update --revision <полный SHA коммита в main opencode-worker> [--timeout 60]
```

- `--revision SHA` — обязателен, полный 40-значный SHA выпуска, уже влитого в `main` репозитория opencode-worker.
- `--timeout СЕК` — bounded ожидание готовности API после рестарта (по умолчанию 60 с).
- `--json` — вывод полного структурированного результата.

Что делает команда (через общий модуль `update.mjs`, тот же код, что и HTTP-маршрут):

1. проверяет, что ревизия — полный 40-значный SHA;
2. фиксирует «до»: модель, `modelSource`, `modelTier`, отпечаток ключа NVIDIA, состояние паузы и `ocw.service`;
3. вызывает `sudo bash update.sh --revision <SHA> --timeout <N>` (требует root/passwordless sudo);
4. после завершения скрипта проверяет `GET /status` (HTTP 2xx), что `/opt/opencode-worker/REVISION`
   совпадает с ожидаемым SHA, что пауза восстановлена, что модель и ключ провайдера не изменились,
   и что `ocw.service` активен;
5. возвращает понятный результат: «Обновление завершено: ревизия X, API готов, ревизия подтверждена»
   либо причину ошибки.

### Привилегированная служба обновления

Первичную установку выполняет владелец из закреплённого клона нужного коммита:
`sudo bash updater-install.sh`. Полная `install.sh` тоже устанавливает эту службу.
Повторная полная установка для обновления worker не нужна: bootstrap не меняет версию OpenCode и настройки очереди.
Если установленный worker ещё старый, после bootstrap используйте **новый CLI из того же клона**:

```bash
node ocw.mjs admin self-update --revision <полный SHA этого клона> --socket /run/ocw-updater/updater.sock --json
```

Системная `ocw-updater.service` работает отдельно от пользовательской `ocw.service` и агента. Код находится
в `/opt/ocw-updater` (root, без записи для worker); socket `/run/ocw-updater/updater.sock` принадлежит root:ocworker
с правами 0660. Задания, блокировки, резервные копии и manifests находятся в `/var/lib/ocw-updater`, доступном
только root. Изоляция агента, `NoNewPrivileges` и запрет чтения ключа API сохраняются. Локальный CLI передаёт
задание напрямую через socket без sudo и без ключа API; `--url` или явный клиентский конфиг выбирает HTTP.
`--socket` задаёт адрес локальной службы и не передаёт root-сервису пути к коду или данным.
Адрес API для проверок до и после обновления (`/status`, пауза) служба берёт из клиентского файла воркера
`agent/.config/ocw/client.json` (`url`); `--url` и `OCW_URL` команды `ocw admin` выбирают только транспорт задания.
При смене `host` в `config.json` меняйте `url` в клиентских файлах воркера и владельца
(`/home/master/.config/ocw/client.json`).

Служба принимает только `{kind?: "worker", revision: "<40 hex>", timeout?: 60}`; timeout — 1…600 секунд
ожидания готовности API. Команды, пути и окружение в запросе запрещены. Вид задания отделён от транспорта,
но обновление `kind=opencode` пока отклоняется: закреплённая версия CLI сама по себе не меняется.
Один updater выполняет одно задание; пересечение с ручным `update.sh` защищено общей блокировкой.
Перед установкой SHA проверяется как предок свежего `origin/main` доверенного репозитория opencode-worker.
Пауза, замена выпуска, проверка API/REVISION и rollback выполняются существующим `update.sh`.
Вместе с worker из того же закреплённого выпуска обновляется код updater. Старый процесс сохраняет terminal
результат задания, затем выходит; systemd загружает новый код. Ошибка до завершения установки откатывает оба
каталога кода, живая SQLite не откатывается. Повторный запуск root-службы после её аварии помечает незавершённое
задание `interrupted`, автоматически повторно установку не запускает; владелец проверяет выпуск и паузу.

При выключенном `strictDirectPanel` оба HTTP-маршрута `POST /admin/update` и `POST /admin/self-update` передают задание в root-службу и сразу
возвращают HTTP 202: `{jobId, kind, revision, timeout, status: "accepted", statusUrl}`. `GET /admin/update/:jobId`
читает долговечный статус `accepted|running|succeeded|failed|interrupted` и `result` после завершения.
HTTP 400 означает неверные параметры, 409 — другое обновление уже идёт, 503 — root-служба не установлена
или недоступна. Проверки Bearer token и запрет браузерного Origin сохраняются.

CLI `ocw admin update` и `ocw admin self-update` используют один путь: принимают jobId и ждут результата,
переподключаясь к API после его рестарта. POST при неоднозначном обрыве не повторяется: статус известного
jobId можно прочитать через `GET /admin/update/:jobId` или локальный socket `GET /jobs/:jobId`.
Плановое задание может вызвать ту же CLI-команду; расписания установщик самостоятельно не создаёт.

### Самообновление воркера

Воркер обновляется сам: `workerUpdate.enabled` в его конфиге включает цикл проверки (`checkMs`, по умолчанию час),
который сравнивает закреплённую ревизию выпуска (`REVISION` рядом с кодом) с HEAD `origin/main` доверенного
репозитория (`git ls-remote`; `workerUpdate.repo` переопределяет URL). При `workerUpdate.autoApply` (по умолчанию
true — проверка включена значит обновление применяется) доступное обновление подаётся заданием в
`ocw-updater.service` через сокет — без sudo и без ключа API; служба проверяет SHA по свежему `origin/main`,
делает бэкап и откат, перезапускает только API (идущая попытка продолжает работу). Состояние видно в `/status`
(`update`: `currentRevision`, `latestRevision`, `available`, `lastJobId`, `lastJobStatus`, готовая команда
`selfUpdateHint`). Чтобы только наблюдать без авто-применения — `autoApply: false`; задание тогда подаётся
вручную той же командой, что и владелец:

```bash
ocw admin self-update --revision <SHA из main opencode-worker> --socket /run/ocw-updater/updater.sock --json
```

Владелец (`master`) проходит к тому же сокету через группу `ocworker` (`usermod -aG ocworker master`), sudo для
обновлений не нужен. Без legacy-цели `targetVersion` (semver) сравнение идёт по ревизиям; если сеть или `REVISION`
недоступны, проверка откатывается на сравнение версий с `targetVersion`. Падение задания updater не роняет
воркер: ошибка попадает в `/status`, повтор — на следующем цикле проверки.

## Команды

```bash
ocw add --project tfc-plans --text 'Dev-задача #430 «Название» — dev_get id=430 — http://localhost:5173/dev?task=430'
ocw add --project tfc-plans --file prompt.txt
ocw list
ocw current
ocw show ID
ocw logs ID --attempt 1
ocw logs ID --attempt 1 --offset 65536 --limit 65536 --filter git
ocw logs ID --attempt 1 --stream journal
ocw diagnose ID
ocw diff ID --attempt 2
ocw export ID --attempt 2 --out /tmp/attempt-2.tar.gz
ocw restore ID --attempt 2
ocw cancel ID
ocw retry ID
ocw retry ID --resume
ocw retry ID --resume --force
ocw history
ocw status
ocw resources
ocw model
ocw model --check
ocw pause
ocw resume
ocw run [--timeout 120] [--cwd КАТ] [--] <команда> [аргументы…]
ocw schedule [--at ДАТА | --every ИНТЕРВАЛ] [--timeout 60] [--cwd КАТ] [--] <команда> [аргументы…]
ocw schedule list | show ID | cancel ID
ocw admin update --revision <SHA> [--timeout 60] [--json]
ocw admin self-update --revision <SHA> [--timeout 60] [--json]
ocw add-next [--current ID]
ocw check
```

`--file -` читает stdin, `--json` выдаёт JSON, `--config` задаёт клиентский файл, `--url` меняет адрес.
`list/current/history` возвращают ID очереди, а не номер dev-задачи. Дубли активного номера в одном проекте запрещены.
Номер извлекается из `dev_get id=…`/`Dev-задача #…`; конфликт номеров отклоняется. Ссылка localhost не открывается.
`pause` останавливает запуск новых задач; текущая продолжает работу. `cancel` останавливает текущую.
`model` показывает выбранную модель и состояние каталога NVIDIA, `model --check` запускает их обновление сейчас
или присоединяется к уже идущей проверке и ждёт её результат в пределах переданного сервером срока.

### Ручная проверка моделей

`POST /model/check` не выполняет проверку внутри HTTP-запроса: он быстро возвращает **202** и задание
`{jobId, status: "running", statusUrl, startedAt, finishedAt, deadlineMs, deadlineAt, pollIntervalMs, progress, error,
result}`. Повторный `POST`, пока задание `running`, возвращает тот же `jobId` и не запускает вторую проверку. После
`status: "succeeded" | "failed"` следующий явный `POST` создаёт новое задание.

`GET /model/check/:jobId` (адрес уже содержится в `statusUrl`) возвращает **200** с актуальными `status`, `progress`,
`error` и `result`; неизвестный идентификатор — **404**. При успехе `result` — привычный снимок `modelState`. `GET /model`
также содержит `checkJob`: текущее либо последнее задание без вложенного `result`. Поэтому краткий статус виден в
`ocw model --json`, а полный результат читается по `statusUrl`, например:

```bash
curl -H "Authorization: Bearer $OCW_TOKEN" "$OCW_URL/model/check/$JOB_ID"
```

Во время `running` повторный `ocw model --check --json` безопасно присоединится к тому же заданию. Если нужен именно
результат уже завершённого задания, используйте его `statusUrl`, а не новый `POST`: после terminal он по контракту
запускает следующую проверку. Задания и их результаты хранятся только в памяти процесса воркера, максимум последние
**20**; перезапуск процесса эту историю не сохраняет.

`deadlineAt = startedAt + modelCheckDeadlineMs + modelAvailabilityDeadlineMs` — граница ожидания **клиента**, а не
отмена серверной работы. CLI опрашивает `statusUrl` с интервалом `pollIntervalMs`; каждый HTTP-запрос имеет свой
таймаут, а после общего дедлайна выполняется ещё одно короткое финальное чтение. Исходы `ocw model --check`:

- `succeeded`: в stdout выводится прежний `modelState` (теперь с `checkJob`), код выхода **0**;
- `failed`: в stdout выводится статус задания с `jobId`, понятная ошибка — в stderr, код выхода **1**;
- ожидание истекло при `running`: в stdout выводится статус с `jobId`, в stderr — **«Проверка продолжается»**, код
  выхода **0**. Это не объявляется ни успехом проверки, ни её сбоем; обрыв или остановка ожидания CLI серверную
  проверку не отменяют.

С `--json` stdout всегда остаётся машиночитаемым JSON, человеческие сообщения идут в stderr. Общий 120-секундный
HTTP-таймаут больше не ограничивает всю серверную проверку.

Если ответ на исходный `POST` потерян или истёк его транспортный таймаут, CLI **не повторяет POST вслепую**. Он читает
`GET /model` и наблюдает найденный текущий/последний `checkJob` через `statusUrl`, даже если тот уже завершился; в stderr
появляется предупреждение о восстановлении. При одновременных внешних запусках такое восстановление не доказывает, что
найденное задание создано именно этим вызовом, зато исключает новый дубль после terminal. Если `checkJob` восстановить
нельзя, команда завершается ошибкой с явным неизвестным исходом запуска; автоматического второго `POST` нет.

`diagnose` — разбор задачи: все попытки с причинами, последний полезный шаг, активная команда, длительность,
проверяемые артефакты, состояние dev-задачи и повтор одного шага без прогресса. `diff` — изменения попытки и
связанные worktree всех проектов (работа могла вестись в другом репозитории). `export` собирает артефакты
попытки в архив, `restore` возвращает worktree отменённой попытки из её архива — вручную в закрытые каталоги
заходить не нужно. `retry --force` нужен, если зафиксирован повтор шага без прогресса: повторять неизвестные
побочные эффекты без явного решения нельзя.

`ocw run` выполняет команду от имени воркера (через API, не от имени вызывающего): вывод возвращается в stdout/stderr,
код выхода пробрасывается. Команда (как и задания `ocw schedule` и запуски `opencode` самим воркером) живёт во
временном scope-юните systemd, а не в cgroup API: потомки команды (демоны, MCP-серверы) переживают саму команду,
но снимаются вместе со scope сразу после её выхода или таймаута — в ограниченном cgroup API они не остаются
(инцидент dev #751: `opencode serve --service` и MCP-процессы в cgroup `ocw.service` довели его до OOM-килла).
`ocw schedule` создаёт разовое (`--at 2026-12-08T10:00`, `+30m` или мс epoch) или
повторяющееся (`--every 15m`; минимум 1 минута) задание; задания хранятся в `schedule.json` в каталоге состояния
и запускаются циклом самого воркера (по умолчанию раз в `schedulePollMs`, 15 с), переживают перезапуск службы.
`schedule` без `--at`/`--every` ставит задание «как можно скорее». Вывод последнего запуска хранится в записи задания.

## Защищённые пути

`protected-paths.json` (рядом с кодом) перечисляет пути, в которых запрещены деструктивные действия:
удаление и перезапись файлов, изменение владельца/прав, изменение unit-файлов systemd, закрытие портов.
Сюда входят SDK и данные стенда (`/opt/minecraft-stand`, `/var/lib/minecraft-stand`), системные
(`/etc/systemd/system`, `/usr/lib/systemd/system`, `/etc/systemd/user`) и пользовательские unit-файлы,
установленный воркер (`/opt/opencode-worker`), код и состояние службы обновления (`/opt/ocw-updater`,
`/var/lib/ocw-updater`, `/run/ocw-updater`) и скрипты установки/обновления (`install.sh`, `update.sh`,
`self-update.sh`, `updater-install.sh`; относительные пути считаются от корня checkout воркера).

Проверяет обе команды (`ocw run` и задания `ocw schedule`, при создании и при запуске) модуль `protected-paths.mjs`:
прямое удаление/перезапись в защищённом пути (rm/mv/dd/tee/chmod/…), перенаправления в него, `sed -i`,
`git reset --hard`/`clean -f` там же, изменение системных служб через `systemctl` без `--user`,
сетевые правила хоста (nft/iptables/ufw/…) и повышение привилегий (`sudo`/`doas`) — отклоняются с понятной
ошибкой. `systemctl --user` (свой user-менеджер воркера, включая `restart ocw`) разрешён.
Это страховка от ошибки агента, а не граница безопасности: абсолютной защиты она не даёт.

HTTP: `POST /tasks {project,text}`, `GET /tasks?status=pending,blocked,running`, `GET /tasks/:id`,
`GET /tasks/:id/logs?attempt=1&offset=0&limit=262144&filter=&stream=output`,
`GET /tasks/:id/diagnose`, `GET /tasks/:id/diff?attempt=`, `POST /tasks/:id/export`, `POST /tasks/:id/restore`,
`POST /tasks/:id/cancel`, `POST /tasks/:id/retry {resume,force}`, `GET /status`, `GET /resources`,
`GET /model`, `POST /model/check`, `GET /model/check/:jobId`, `POST /pause`, `POST /resume`,
`POST /admin/update {revision, timeout?}`.
`GET /status` отдаёт `version` — семвер воркера из `package.json` рядом с кодом (без SHA) — и `update`:
состояние проверки обновления самого воркера (см. «Проверка обновления воркера»).
`POST /run {command, args?, cwd?, timeout?}` — выполнить команду от имени воркера (проверка `protected-paths.json`,
иначе 403); ответ содержит `scoped` — шла ли команда во временном scope systemd (вне Linux или без
пользовательского systemd — `false`); `POST /schedule {command, args?, cwd?, at?, everyMs?, timeoutMs?}` — создать задание (201),
`GET /schedule`, `GET /schedule/:id`, `POST /schedule/:id/cancel`.

## Диагностический API v1

Отдельный read-only HTTP-сервер диагностики: включается явно (`v1Diagnostic.enabled: true` в `config.json`),
слушает только `127.0.0.1` (по умолчанию порт `8791`), не имеет CORS, не принимает браузерные Origin-запросы,
не открывает legacy-маршруты (`/run`, `/schedule`, `/tasks`, `/admin`). Авторизация — отдельный Bearer-токен
(`v1Diagnostic.token`, минимум 32 символа, не совпадает с токеном основного API); отсутствие или неверный токен —
fail-closed (401), а при отсутствии токена в конфиге сервер не стартует. Только `GET`; прочие методы — `405`.

Конфигурация (`config.json`):

- `v1Diagnostic.enabled` — включить сервер (по умолчанию `false`);
- `v1Diagnostic.port` — порт (по умолчанию `8791`);
- `v1Diagnostic.token` — Bearer-токен для оператора (обязателен при `enabled: true`);
- `v1Diagnostic.redactSecrets` — дополнительные строки-секреты (≥ 8 символов) для очистки логов.

Эндпоинты:

- `GET /v1/health` — живость API: `schemaVersion`, `sampledAt`, `workerRevision` (файл `REVISION`),
  `version`, `api.uptimeSec` и `api.startedAt` (время старта v1 API, не хоста), `readiness`
  (`ok/degraded/stale/unavailable/unknown` с кодом причины и `observedAt`), `paused`,
  `queue.waiting/running`, `slots` (сокращённые ID задач, номер и ветка попытки), `tracker`,
  `updater`, `opencode`, `resources`. Отдаёт `200` даже в `degraded`.
- `GET /v1/status` — ограниченный снимок: `version`, `paused`, `waiting`, `running`, краткий `model`,
  краткие `resources`.
- `GET /v1/workspace` — по каждому зарегистрированному проекту: `name`, `revision` (короткий SHA git),
  `dirty` (`true`/`false`/`unknown`), `worktrees` (количество), `pathAvailable`, `disk` (свободно/всего/использовано в MiB).
  Не выдаёт абсолютные пути, remotes, списки файлов, env, stdout, конфиги или сырые исключения.
- `GET /v1/attempts/:id/:attempt/report` — типизированный отчёт по попытке: исход задачи, `outcome`,
  `reason`, `completion` (`late`/`caveat`/`failed`/`unknown`), очищенный `result` (без сырого отчёта,
  абсолютных путей, ключей и персональных полей), `artifacts` (список с размерами), `release`, `loop`,
  `worktrees`. Не открывает чужие сырые отчёты, конфиги или абсолютные пути.
- `GET /v1/attempts/:id/:attempt/logs` — очищенные постраничные диагностические логи потоков
  `output`, `journal`, `tools`, `system` после redaction секретов. Параметры запроса: `offset` (байт),
  `limit` (максимум 64 KiB), `stream`. Ответ содержит `cursor`/`next`, `truncated`, `complete`, `size`,
  `lines`. Произвольные regex и file paths не поддерживаются; недопустимый поток — `400`.
- `GET /v1/attempts/:id/:attempt/archive` — безопасный архив (`application/gzip`) с безопасным `manifest`
  в заголовке `X-Diagnostic-Manifest` (схема, время генерации, формат, размер, дайджест SHA-256, список файлов с
  размерами и дайджестом каждого файла). Единственный файл — сгенерированный `diagnostic.json` (payloadVersion 1):
  `schemaVersion`, известный `outcome`, неотрицательные safe integer `number`, `startedAt`, `finishedAt`, `activeMs`,
  `steps`, `toolCalls`; сомнительное значение становится `null`. Свободный текст и неизвестные поля исключены.
  Файлы каталога попытки вообще не читаются: логи, ввод, промпты, результаты, env, архивы и ссылки не включаются.
  Tar создаётся в памяти: entry имеет режим 0600, uid/gid/mtime=0, имена владельца/группы отсутствуют; исходные права не меняются.
  Лимит до и после сжатия — 5 MiB, при превышении — `413`; временные файлы не создаются.
  Bearer/GET, заголовки и schemaVersion 1 сохранены; потребитель должен сверять manifest, а не ожидать старые имена.

Прогресс выполняющейся попытки runner пишет в `progress.json` каталога попытки: sessionId, шаги, токены
из нативных `session.step.ended`/`session.step.failed`, счётчик и последние вызовы инструментов, последний текст и `plan` — пункты
чек-листа dev-задачи (крупные подзадачи, которые ведущий раздаёт исполнителям). План обновляется при старте и
раз в несколько секунд, поэтому отметки `dev_check` появляются в прогрессе без перезапуска попытки. Рядом — `session.jsonl`,
транскрипт v2 со стабильными id блоков: поток текста и опубликованных рассуждений, вход/вывод/ошибки инструментов,
шаги и активность. Все отображаемые строки очищаются от секретов до записи.
`usage.json` — итог по сессиям дерева попытки: для каждой сессии роль (ведущий/исполнитель), название, модель,
статус, начало и конец работы, токены по пяти категориям и число шагов. Runner обновляет файл вместе с прогрессом,
поэтому он переживает аварийное завершение; демон прикладывает его как `usage[]` к финальному транскрипту
(`final=true`), а сервер сборки отдаёт итог в `GET /dev/sessions/:id` без транскриптов. Ведущая сессия получает
исход попытки (в том числе таймаут или отмену), сессии без шагов и токенов в итог не попадают.

`tokenUsageScope: "session"` обозначает накопленный расход всего дерева сессии, включая исполнителей и
историю до продолжения попытки. `tokens` суммирует уникальные шаги по паре sessionID/assistantMessageID;
повтор live/replay не удваивает расход. Расход суммаризации (`session.compaction.ended` и ошибки с переданными
токенами) тоже включён в `tokens`, с дедупликацией по durable event.id; число шагов и текущий контекст он не меняет.
`contextTokens` — токены последнего запроса ведущей сессии, отдельно от
накопленного расхода; заполнение входного контекста равно input + cacheRead + cacheWrite. В OpenCode 2.1.4
input исключает кэш, output исключает reasoning: общий расход — сумма всех пяти полей. Отсутствующие
сведения остаются неизвестными; нули не подставляются вместо непереданных провайдером значения.
`contextLimit` — лимит контекста текущей модели, берётся из данных OpenCode API `/api/model` (`limit.context`), а не вычисляется своей таблицей лимитов; отображается на сайте как заполнение контекста против лимита модели.

## Попытки, журнал и диагностика

Результат каждой попытки хранится один раз и больше не меняется: первая финализация побеждает. Итог задачи
ссылается на актуальную попытку (`result.attempt`), поэтому отменённая попытка не показывает результат прошлой.
Причины финализации единые: `completed`, `failed`, `cancelled`, `timeout` (превышено время), `idle` (нет вывода),
`memory` (защита памяти или OOM), `start-failure` (запуск не состоялся). Пока задача выполняется, её итог —
текущая попытка в состоянии `running`.

Код CLI 1 без события ошибки принимается как завершение с предупреждением только при свежем
`outcome=succeeded` той же ведущей сессии из API OpenCode и завершённых известных дочерних сессиях.
Старый успех возобновлённой сессии, активный исполнитель, сигнал или ошибка не подтверждают завершение.
Предупреждение сохраняется в результате и истории (`warning`, `completionKind=warning`), а доказательство —
в журнале попытки. Сам по себе закрытый статус dev-задачи технический исход попытки не переписывает.
Снимок завершённой попытки также несёт `completionKind=handoff`, если в сохранённом отчёте явно назван
вынесенный в отдельную `#N` остаток работы. Это только оговорка отображения; передача исследовательского MVP
и обычное «не проверено» её не создают. Старые неизменяемые исходы сохраняются.

Журнал попытки — `journal.jsonl` в её каталоге: дописываемые записи со временем, стадией и результатом.
Стадии: `worker`, `git`, `tracker`, `model`, `tool`, `check`, `network`, `retry`, `resume`, `systemd`. Пишут и
очередь (запуск, остановка, причина завершения unit), и агент (fetch, worktree, старт в трекере, запуск модели,
вызовы инструментов, коммиты). Вызовы инструментов идут отдельным потоком `tools.jsonl`, системный журнал unit —
`system.log`.

Журналы читаются курсором: `offset` — байт, с которого читать, `limit` — сколько байт отдать. Курсор всегда на
границе строки, длинная строка добирается целиком: JSON посередине не режется. `filter` — подстрока или
`/регулярное выражение/`. Потоки: `output` (журнал агента), `journal` (стадии), `tools` (инструменты),
`system` (журнал systemd). Полный файл лежит в каталоге попытки; `ocw export` собирает каталог в архив.

Сетевые ошибки описываются одинаково: операция, безопасный адрес (без учётных данных и query), HTTP-статус,
код причины (`ECONNREFUSED`, `ENOTFOUND`, …) и длительность. Код узнаётся и из текста: провайдер шлёт
«ENETUNREACH: …» без поля code, ssh — «Temporary failure in name resolution». «fetch failed» без адреса и
причины больше не попадает в журнал: адрес, статус и код видны и в журнале стадии, и в `ocw diagnose`.
Таймауты подключения, заголовков и тела Undici (`UND_ERR_*`), разрыв сокета и `TimeoutError` также
распознаются без вспомогательного текста «fetch failed»; ошибки аргументов Undici сетевыми не считаются.

Сбой сети не роняет задачу: сеть на стенде пропадает и возвращается, и worker её дожидается. Пока проверка связи
(`networkProbeUrl`, по умолчанию — адрес трекера) не видит сети, задача стоит `blocked` с причиной
«Ожидание сети» и лимит попыток не расходуется. Любая ошибка до внешних действий агента (без вызовов
инструментов), кроме блокирующего сбоя подготовки Git основной копии и отказа записи в origin (см. «Исполнение и
отмена»), повторяется новой попыткой
в общем лимите `maxAttempts` (по умолчанию 4:
попытка плюс до трёх повторов). После старта попытку заново не повторяют (инструменты уже действовали вовне):
при обрыве потока продолжение допускается в исходной сессии, модели и рабочем дереве при
подтверждённом отсутствии внешних действий. Для задачи трекера требуется точное положительное поколение.
У локальной задачи без трекера поколение может отсутствовать с обеих сторон. Контроллер сверяет результат
SQLite, ведущую сессию, провайдера и ветку при планировании и перед запуском. Передача работы, намерение
выпуска или квитанция доставки по записи очереди требуют ручной сверки. Отказ не запускает задачу заново
после восстановления сети. Старые автоматические продолжения без сохранённой привязки требуют ручной проверки.
Автопродолжение после давления памяти требует `memoryIdleAutoResume: true` в конфиге владельца.
По умолчанию флаг выключен. Обновление или перезапуск без этого параметра сохраняют прежний отказ по idle
с ручной сверкой и прежним возвратом задачи в трекер по правилам idle. Небулево значение отклоняется. Выключение флага запрещает и уже сохранённое продолжение.
Включать флаг можно только после отдельной приёмки настоящих systemd и OpenCode.
Изолированный native harness, его одноразовый допуск и границы доказательства —
[docs/memory-idle-native.md](docs/memory-idle-native.md).
Закреплённый приватный entrypoint с durable persistence и отдельная source/CI-сборка —
[docs/opencode-persistence.md](docs/opencode-persistence.md).
Ручные `retry`, `retry --resume` и `--force` после нового результата `memory-idle` отклоняются до изменения трекера
и файлов. Их отдельная приёмка отслеживается в #1021. Обычный результат `idle` сохраняет прежний маршрут.
При явном включении и сокращённом таймауте из-за давления памяти контроллер даёт первой попытке NVIDIA до трёх секунд
на подтверждение прерывания через OpenCode, затем останавливает unit. Для единственного продолжения
нужны непрерывный журнал исходной сессии без внешних действий, подтверждение остановки процессов,
освобождение резерва и те же проверки, что при обрыве потока. Старт ждёт задержку повтора и устойчивое
восстановление памяти. Перед стартом признак остановки и её параметры сверяются с первым результатом SQLite.
При сбое или таймауте уже запущенного продолжения контроллер также учитывает причину остановки предыдущей попытки в SQLite.
При рестарте во время остановки, незавершённом инструменте или неполных
доказательствах требуется ручная сверка без автоматического возврата в трекер.

Повтор одного проваленного шага без прогресса (тот же сбой снова и снова, между повторами нет ни коммитов, ни
успешных проверок) распознаётся по журналу: попытка финализируется, снимок `loop.json` сохраняется в её
каталоге, владельцу уходит уведомление в трекере, автоматический повтор запрещён. Следующий повтор требует
`--force`: неизвестные побочные эффекты повторять без решения человека нельзя. Итог попытки (finalize), гибель
unit (systemd) и сбои до старта агента зацикливанием не считаются: это исходы, а не шаги агента.

## Очередь и dev-трекер

Хранилище очереди — dev-трекер на сервере сборки: dev-задача в статусе `queued` («В очереди воркера», исполнитель —
ник воркера) ждёт воркер, и на сайте `/dev` она не видна как свободная — `dev_start` другого агента отклоняется.
Порядок выполнения задаёт очередь на сайте (`GET order=queue`, порядок — `queued_at`): воркер забирает задачи
сверху вниз, и пересортировка на сайте доходит до уже забранных ждущих записей — сверка применяет порядок ко
всей своей очереди, а перед выбором следующей задачи берёт его свежим (не старее `queueOrderTtlMs`). Поставить можно с сайта (кнопка «Передать воркеру»
в карточке) или через `ocw add`: постановка сначала помечает задачу в
трекере и отклоняется, если трекер её не принял (задача в работе у другого агента и т.п.). Воркер сам забирает
`queued`-задачи — сверка раз в `trackerPollMs`, проект для забранных — `pullProject`, по умолчанию проект с
репозиторием `workflowRepo`. Повторная постановка задачи, которую воркер уже завершал или возвращал в «Надо»,
берётся снова, если она сделана позже его записи об этой задаче; пока отложенный итог попытки (возврат или
запись) не доставлен в трекер, задача не берётся, а доставка не отменяет постановку, сделанную позже сбоя.
Статусы возвращаются сами: запуск переводит задачу в `doing` (это делает runner);
снятие с сайта и финальный сбой — дроп — возвращают задачу в `todo` с записью в журнале, независимо от того,
начал ли агент работу (задачу, которую ведёт другой агент, воркер не трогает); отмена владельцем после старта
агента оставляет статус и добавляет запись в журнал. `retry` снова ставит задачу в очередь трекера.
Успешная попытка статус сама не меняет: отчёт, пункты чек-листа и закрытие — работа агента, и промпт попытки
требует отмечать пункты по ходу работы (`dev_check` сразу после проверки пункта) и закрывать задачу в конце.
Если попытка завершилась, а dev-задача осталась открытой (backlog, todo, queued, doing), воркер оставляет
владельцу заметку в трекере со счётчиком пунктов чек-листа — проверить итог попытки и закрыть задачу или
поставить в очередь повторно; сам он статус не меняет, авто-«готово» при неотмеченном чек-листе было бы ложью.

Зависимости (связи `blocks` в трекере) очередь уважает сама: трекер не отдаёт в работу задачу, у которой
предшественник не завершён (409 на старте). Такую задачу воркер не запускает и не расходует на неё попытки —
он пропускает её на `blockedDeferMs` и берёт следующую, а в снимке для сайта показывает причину («Задача #N …
не завершена»). Блокировка снимается в трекере сама, когда предшественник закрыт: следующая сверка очереди
возвращает задачу в работу. Гонка (очередь устарела на момент старта) обрабатывается тем же правилом: 409 по
зависимости — не провал попытки и не дроп, а отложенная задача с точной строкой причины в журнале.
Без `TFC_PACK_URL`/`TFC_PACK_TOKEN` в `worker.env` очередь работает локально, без трекера.

### Клиент TaskService v1

`createTaskServiceClient` из `task-service-client.mjs` принимает адрес OCW API (HTTPS, HTTP только
на loopback), отдельный токен воркера, проект и идентификатор экземпляра. Поддерживает страницы очереди,
получение и создание карточки, подготовку зависимостей, постановку в очередь, журнал, аренду с продлением,
освобождением и завершением с отчётом. Задачи адресуются полным TaskRef. Записи не повторяются автоматически:
при потере ответа нужно сверить результат. Ключ идемпотентности задаёт вызывающий код.

При обрыве связи или ошибке сервера после `POST /tasks/:ref/start` клиент единожды запрашивает
`POST /tasks/:ref/start-receipt` с той же привязкой. Повторного старта нет. Если квитанция не подтверждена,
задание исполнителю не выдаётся. После перезапуска доступна только инспекция `inspect-start` с признаком
`recoveryOnly`. Она не даёт права запустить код. В режиме TaskService неопределённый исход препятствует
повтору даже при смене поколения очереди. [Доверенная сверка](docs/reconciliation-controller-canary.md)
остаётся отдельной от демона.

Аренда не даёт разрешения исполнять код. Для изолированной попытки `claimOrdinaryBrief` принимает
`taskService`, `taskRef` и стабильный `claimIdentity` вместо `tracker`. Требуется расширение TFC
`POST /tasks/:ref/start` с точной квитанцией текущей попытки. В изолированной службе с WSS и единственным проектом ordinaryFree
задайте в конфигурации `"ordinaryTaskService": {"project":"example","url":"https://ocw.example","refPrefix":"tfc:pack/pack:"}`.
В отдельном `worker.env` задайте `OCW_TASK_TOKEN` для адресного допуска, уберите TFC_PACK_URL и TFC_PACK_TOKEN
также из окружения процесса. Требуется отдельный пустой stateDir. Привязка очереди к источнику сохраняется
в SQLite и запрещает переключение обратно в том же каталоге. При откате остановите отдельную службу и
используйте исходную конфигурацию с её собственным каталогом. Допускаются только изолированные запуски
ordinaryFree, очередь короче 1000 записей. Режим не обеспечивает автоматическое закрытие задачи после
адресного старта, перенос остальных путей раннера и согласование отчётов отслеживаются в #1089. Публикация WSS отдельно от этого
не переключает очередь. Локальная проверка SQLite без ключей реальных служб:
`OCW_API_DIR=/путь/к/ocw-server node --test test/task-service-interop.mjs test/task-admission-interop.mjs`.

### Многопроектная очередь TaskService (только наблюдение)

Промежуточный контракт маршрутизации, **не допуск к выполнению**. В отдельной конфигурации с
`strictDirectPanel: true`, WSS и проверенным реестром `projects` из нескольких отдельных клонов:

```json
{
  "ordinaryTaskService": {
    "observeOnly": true,
    "projects": ["example-a", "example-b"],
    "url": "https://ocw.example",
    "refPrefix": "tfc:pack/pack:"
  }
}
```

Перечень должен совпадать с ключами полного `config.projects`, без повторов и fallback. Один глобальный
`GET /tasks?state=queued&sort=queued_at&limit=1000&offset=0` возвращает общий порядок, не слияние результатов
нескольких запросов по проектам. Проверяются точный TaskRef/числовой ID, состояние, разрешение, поколение,
count, отсутствие повторов и порядок queuedAt/ID. Ровно 1000 строк, неправильный ответ или обрыв не меняют
последний локальный снимок очереди. Неизвестный project остаётся заблокированным; известный показывает, что
требуется отдельный допуск. Устаревшее поколение не принимается. Новое постановочное поколение заменяет
только локальную запись наблюдения без попыток, не меняет карточку и не повторяет старую попытку.

Нужен **новый закрытый пустой stateDir** (конфигурация и environmentFile находятся отдельно). До
конструирования Store читается существующий файл базы в readonly и отклоняется несовпадающий marker,
любая попытка или чужой supervisor. Запись marker фиксирует набор проектов и observeOnly. Режим
не принимает старую очередь, не выдаёт профиль запуска, не делает запросов модели, не запускает
scheduler/updater/supervisor; локальный API и управление отклоняют запись. Исходная single-project
конфигурация сохраняет контракт. Для изменения перечня нужен новый stateDir.

У этого этапа нет права принимать решение о завершении #862/#853: на живом контуре остаются
защищённый профиль выполнения для каждого проекта, проверка старых поколений/квитанций перед переносом,
источник истории/статистики и доказательство доставки результата в канонические репозитории. Не подключать
пустой stateDir наблюдателя к действующему publisher до согласованного переключения с сохранением данных.
Откат source — прежний коммит, прежняя конфигурация и нетронутый stateDir; откат наблюдателя не меняет трекер.

Локальные tests: `node --test test/ordinary-multiproject-observe.test.mjs`, а для проверки настоящего адаптера
версии OCW Server v1.2.0 — `OCW_API_DIR=/path/to/tfc-server/ocw-server node --test test/ordinary-multiproject-interop.mjs`.
Обе проверки используют только loopback и временные данные.

### Прямой канал OCW API

Режим включают через окружение **процесса службы**, отдельно от файла окружения заданий.
Задать одновременно `OCW_WSS_URL=wss://<сервер>/ocw/events`, `OCW_WSS_TOKEN_FILE` (путь к файлу
ключа воркера в формате base64url без заполнения), `OCW_CONTROL_PORT`, `OCW_CONTROL_CERT`,
`OCW_CONTROL_KEY` и `OCW_CONTROL_CA` (пути к PEM сертификату, ключу и выделенному УЦ клиента OCW API).
Адрес прослушивания `OCW_CONTROL_HOST` по умолчанию 127.0.0.1, `OCW_WORKER_ID` — main.
Для WSS с внутренним УЦ задать `NODE_EXTRA_CA_CERTS` перед запуском. Исключить заголовок
`Sec-WebSocket-Protocol` из журналов прокси. Хранить ключи вне репозитория и каталогов задач.

В этом режиме все снимки и сессии идут исключительно через WSS. Подтверждение записи — ack с номером
сообщения. Через 8 с без ack канал переподключается. В пределах процесса сохраняются до
32 неподтверждённых сообщений суммарно до 16 МиБ. По курсору сервера повторяются только недоставленные
сообщения с прежними номерами и идентификаторами. Перезапуск воркера или утрата курсора начинают
новый поток с полного снимка. Каждое подключение восстанавливает подписки.
Отказ канала не переключает публикацию на трекер. Для отката остановить службу, согласованно переключить
панель и сервер на прежний источник, убрать переменные `OCW_CONTROL_*` и `OCW_WSS_*` и запустить службу.
Режим публикации не меняет источник очереди. До открытия `queue.db` Worker проверяет
совместимость источников независимо от флага строгой панели.

| Источник                                                                                    | Совместимость с прямым каналом                                                                                                                      |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Локальная очередь без трекера                                                               | Разрешена. Это не подтверждает доступ к задачам Pack.                                                                                               |
| `ordinaryTaskService`                                                                       | Разрешён один проект `ordinaryFree` с адресным допуском и отдельным `stateDir`. Настройки Pack запрещены.                                           |
| Трекер TFC без имени агента, с `agentName=OCWorker` без учёта регистра или с `ordinaryFree` | Запуск отклоняется. Для `queueClaim` и прежнего `executorAdmission` нужен снимок в Pack. Частный маршрут меняет транспорт, зависимость сохраняется. |
| Другой агент TFC без указанных допусков                                                     | Этот запрет не применяется. Права на задачи проверяет трекер.                                                                                       |

Служба создаёт трекер TFC при наличии одновременно `TFC_PACK_URL` и `TFC_PACK_TOKEN`,
дополняя значения из файла окружением процесса. Без пары и без частного маршрута трекер
не создаётся. При частном маршруте неполная настройка отклоняется. Не переименовывайте
агента для обхода допуска.

#### Строгое управление прямой панелью

Флаг `strictDirectPanel` в config.json принимает только boolean, по умолчанию `false`.
Значение `true` требует прямого канала. gRPC-команды общей паузы и паузы исполнителя
требуют текущую `expectedWorkerEpoch` даже при повторе известного commandId.
Без поля возвращается `missing_epoch`, при несовпадении — `stale_epoch`.
Исторические квитанции доступны через `GetCommandResult`.

В этом режиме старые POST на `/pause`, `/resume` и их варианты `/executors/{main|freellmapi}/…`
возвращают 403, включая CLI, loopback и прокси. Закрыты также POST `/run` и `/schedule`,
которые позволяли выполнить произвольную команду от UID службы. Ранее созданные задания
расписания сохраняются. До включения проверьте их и исключите доступ недоверенного кода
к UID службы.

При строгом управлении POST `/admin/update` и `/admin/self-update` также возвращают 403.
Владелец передаёт задание напрямую через штатный сокет updater с существующими правами.
До включения строгого режима обновите Worker и updater до совместимого выпуска.
Старый Worker без `updatePauseEpoch` при включённом флаге и целевой выпуск без
`update-pause.mjs` блокируют замену. При выключенном флаге сохраняется прежний HTTP-протокол
без проверки владельца паузы (#1112).

В строгом режиме `update.sh` запускает клиент от UID службы. Закрытый каталог
`--control-dir` должен совпадать с абсолютным `stateDir` без ссылок в конфигурации.
Из статуса клиент берёт номер эпохи для имени локального сокета. При установке ручной
паузы Worker атомарно сохраняет случайный идентификатор клиента и версию управления в SQLite.
Исходная ручная пауза сохраняется. Ожидание модели учитывается отдельно.
После рестарта или отката клиент заново читает эпоху. Снять паузу можно только в текущей
эпохе по тому же идентификатору и версии. Повторная запись паузы или изменение паузы
исполнителя отменяет автоматическое снятие. При потере ответа клиент не повторяет снятие.
Проверьте фактическое состояние через панель и согласуйте дальнейшее действие с владельцем.

Аварийный вход доступен только на локальном Unix-сокете в закрытом каталоге `stateDir`
владельца службы (0700). Его точный путь печатается при старте и меняется вместе с эпохой.
Используйте только актуальный адрес из журнала службы. Например, для общей паузы:

```sh
curl --fail --unix-socket "$OPERATOR_SOCKET" -X POST http://localhost/pause
```

Доступны также `/resume` и те же действия для `/executors/main` и `/executors/freellmapi`.
Сокет принимает только эти POST, сам подставляет текущие эпоху и версию и записывает
квитанцию через WorkerControl. Граница доступа — права ОС на каталог. Процессы того же UID
не изолированы друг от друга. Не проксируйте сокет.

Для отката только строгого управления верните `strictDirectPanel=false` при согласованном
перезапуске с тем же источником очереди. Паузы и квитанции сохраняются, эпоха меняется.
При возврате на Pack одновременно отключите прямой канал, восстановите прежний источник
и его `stateDir`, дождитесь свежего снимка и канала сессий до допуска задач.
Проверка без рабочих ключей — `node --test test/strict-direct-panel.test.mjs`.

#### Статистика и протокол управления

Разделение статистики в прямом режиме согласуется через `hello.payload.statisticsProtocol=statistics-v1`
на `/ocw/events`. Воркер с файловой SQLite подтверждает версию в снимке и исключает из него
`stats`, `passiveStats` и `qualityCases`. Без точного совпадения сохраняется полный снимок.
Смена режима начинает новый поток с полным снимком соответствующего формата.

После ACK снимка отдельный поток подключается к `/ocw/statistics` того же WSS-сервера с тем же
подпротоколом и токеном. Он требует такое же приветствие и читает согласованный снимок SQLite
только для чтения. Запросов к моделям нет. В конверте версии 1 передаются workerId, workerEpoch,
streamId, seq, eventId, occurredAt, type=statistics и payload с тремя полями статистики.
Это полная замена данных в рамках эпохи, со своим курсором, без изменения версии управления.
Сервер подтверждает запись сообщением `{"type":"ack","seq":N}`. Следующая выборка через 60 с после ACK.
Окно — один кадр до 8 МиБ. При разрыве, превышении размера или отсутствии ACK за 8 с подключение
повторяется через 5 с с новым streamId и seq=1. Пока кадр слишком велик, статистика недоступна.
Проверка двух сокетов — `node --test test/statistics-interop.mjs` с временными сертификатами
и переменными из проверки совместимости ниже. Сервер в тесте имитирует протокол #1098.

Приватный gRPC WorkerControl обслуживает GetCapabilities, GetState, GetCommandResult и команды
PauseExecutor/ResumeExecutor. Пустой executorId задаёт общую ручную паузу. Нужны workerId, commandId,
actor, текущая expectedStateVersion и окно issuedAt…expiresAt до 60 с. Квитанция APPLIED сохраняется
в SQLite вместе с изменением паузы, повтор команды возвращает исходный результат. Квитанции старше суток
удаляются при следующей записи. Снятие ручной паузы (manualPaused) сохраняет ожидание модели (paused).

В прямом режиме снимок и результат APPLIED содержат workerEpoch, положительное безопасное целое.
Маркер WorkerEpochV1 в GetCapabilities.methods сообщает о поддержке проверки и не является методом RPC.
API передаёт expectedWorkerEpoch в JSON payload команды вместе с обычным полем expectedStateVersion
в запросе gRPC. Хеш команды учитывает байты payload. Несовпадение эпохи даёт stale_epoch до возврата
квитанции и изменения паузы, даже если версия состояния после рестарта совпала. GetCommandResult
возвращает исторический результат с исходной эпохой. Смена эпохи в уже использованном commandId
даёт command_conflict. При выключенном строгом режиме старый клиент может опустить поле и сохраняет проверку версии
без защиты от рестарта. Порядок обновления — воркер, API, затем панель.

Для проверки совместимости использовать только временную локальную пару ключа и сертификата для localhost,
допускающую оба назначения TLS. Задать `OCW_API_DIR` (абсолютный путь к ocw-server), `TEST_KEY`,
`TEST_CERT`, `NODE_EXTRA_CA_CERTS` (УЦ тестового сертификата) и вызвать `node --test test/direct-interop.mjs`.

### Стандартный режим без прямого канала

Своё состояние воркер публикует на сервер сборки (`PUT /dev/worker` своим ключом): снимок раз в `snapshotPollMs`
(5 с), при смене состояния — сразу, без изменений — раз в `snapshotHeartbeatMs` (30 с). В снимке: текущая задача
с прогрессом попытки (`progress.json`, включая `plan` — крупные подзадачи), ждущие записи, недавние попытки, ресурсы,
пауза, модель и модели подписки по тирам с доступностью (`models`: id, имя, провайдер, тир, включена ли — по
последней проверке тиров), версия воркера (`version` — семвер из `package.json` рядом с кодом, без SHA) и состояние
проверки обновления самого воркера (`update`). Хранится одной
строкой в SQLite трекера; сайт `/dev` читает его с сервера сборки (вкладка «Очередь воркера», состояние —
в карточке задачи), к воркеру напрямую не ходит.

Сообщения сессии сайт получает по запросу через тот же сервер сборки — каналом «воркер — сервер — сайт»
(`session.mjs`). Демон держит одно исходящее SSE-соединение (`GET /dev/worker/stream`: кто смотрит задачу и запросы
«отдай лог», keepalive каждые 20 с; обрыв — переподключение с экспоненциальной паузой до 60 с) и шлёт наверх
`POST /dev/worker/session`: хвост `session.jsonl` смотрящей задачи (новый зритель получает последние 300 событий,
после уплотнения повторных id; дальше — по мере записи), ответы на запросы (последние 256 КиБ `output.log`) и итог попытки. Пока задачу никто не
смотрит, транскрипт по сети не идёт; после ухода последнего зрителя подписка держится ещё `sessionUnsubscribeMs`
(30 с). Когда попытка закончилась — при любом исходе, включая отмену и kill, когда runner уже ничего не сделает, —
демон один раз заливает итоговый транскрипт (уплотнённый хвост до 1 МиБ) на сервер: завершённые сессии читаются на сайте без
воркера. Если `session.jsonl` отсутствует, демон сохраняет хотя бы исход и время попытки. На сервер воркер ходит тем же
ключом, что и за задачами; снимок и канал принимают только роли `admin` и `worker`.

## Нативный поток OpenCode

Нужен OpenCode с контрактами версии 2.1.4: `serve --stdio`, `run --server`, `/api/event` и экспериментальный
журнал `/api/experimental/session/:id/log`. `opencode-session.mjs` поднимает отдельный сервер на loopback с
автоматическим портом и случайным паролем Basic. Открытый stdin — аренда процесса: EOF завершает сервер;
сервер и CLI остаются внутри systemd-группы попытки. Порт наружу не публикуется. CLI сохраняет `--auto`,
обработку разрешений и вопросов, заданную модель и `--session` для продолжения.

Нативный SSE передаёт части ответа во время генерации. Завершённые данные восстанавливаются по durable-журналу
каждые 10 секунд, при переподключении и перед остановкой; его cursor не является cursor volatile SSE.
Промежуточные дельты при обрыве могут отсутствовать до завершения блока. Потомки ведущей сессии
подтверждаются по `parentID`; у каждого свой durable cursor. Поток сохраняет агента, фактическую модель
из событий OpenCode и уведомление выбора тира из снимка попытки. Профили `ocw-advisor`/`ocw-tier-*`,
их модели и порядок делегирования задаёт механизм выбора моделей, канал вывода их не меняет. Новая попытка продолжения не копирует
историю предыдущей попытки: граница отделяется временем новых событий; чтение прежних журналов не задерживает
запуск CLI. До первого обрыва настоящий seq нового живого события служит безопасной границей старого журнала. `opencode-events.mjs` объединяет дельты в снимки и отправляет их в файл не чаще
150 мс. Старый снимок из replay не откатывает фазу инструмента или активность нового шага.

Транскрипт не копирует provider/native metadata или двоичные вложения. Текст — до 64 КиБ на блок, вход — до
32 КиБ, вывод инструмента — до 96 КиБ, ошибка — до 8 КиБ; превышение помечается явно. Файл ограничен 4 МиБ
с уплотнением снимков; живой хвост на сервере — 400 блоков / 512 КиБ. При больших выводах доступен сырой
журнал в собственных лимитах. Старые runner и сохранённые события без id продолжают читаться. Новый интерфейс запрашивает `v=2`;
уже открытые старые вкладки получают совместимые строки и полные снимки, без дублирования дельт. Метаданные
просмотра ограничены 256 подтверждёнными сессиями; превышение помечается явно.

Порядок совместимого включения: принимающий оба формата pack-server, затем сайт, затем worker и новые попытки.
Перезапуск управляющего worker не переводит уже работающий runner на новый код. Изменения протокола не требуют
миграции таблицы `worker_sessions`.

## Исполнение и отмена

В изоляции Git использует только собственный `~/.ssh/config` через `GIT_SSH_COMMAND`: системные SSH config
не читаются, проверка ключа сервера остаётся включённой.

Задача атомарно занимается через dev tracker без takeover, затем получает собственные ветку/worktree и новую
OpenCode JSON-сессию. После обновления основной копии зависимости устанавливаются через `npm ci` без изменения
lock-файла; ошибка установки останавливает запуск. В TFC worktree ссылки `node_modules/@tfc/*` ведут на пакеты
своей ветки; при продолжении попытки ссылки восстанавливаются. Сдача через MCP повторяет `npm ci` в основной
копии после merge перед push. Используются стандартные навыки проекта, включая проверки, ship, push и deploy.
При взятии dev-задачи runner передаёт `queueClaim: {id, generation}`: идентификатор локальной записи и
поколение постановки из трекера. Сервер tfc-plans разрешает переход старого исполнителя `OpenCode` в `OCWorker`
только для queued, при совпадении поколения и записи в свежем снимке от того же ключа admin/worker. Ручной
`OpenCode` и чужие задачи в работе этим переходом не затрагиваются. Сначала обновляют сервер трекера, затем воркер.

Основная копия общая у обоих слотов, поэтому её подготовка (fetch, merge, `npm ci`) и подготовка выпуска
(`releaseStage`: сверка свежего `main` и повторные проверки в основной копии) идут под одним замком в общем
git-каталоге копии — по очереди, а не одновременно. Иначе `npm ci` одного слота выбивает `node_modules` под
проверками другого, а два `git fetch` делят один ref. Ожидание замка лимит попыток не расходует.
При подтверждённом пустом списке коммитов и чистом worktree без скрытых коммитов выпуск
имеет `checks=not-run`, `delivery=not-requested`; это не подтверждает приёмку результата.
Сбой проверки выпуска содержит безопасные `failure.stage`, `failure.class`, `failure.code`.
Безопасные этап, класс и код видны в причине, журнале и предупреждении истории; публичный снимок пропускает только известные значения.
В квитанцию не включаются stderr, сообщения исключений и произвольные аргументы команд.
Класс `missing-tool` означает полученный от ОС `ENOENT`. Если оболочка systemd-run вернула
только код завершения, сохраняется класс `exit`; причина не угадывается по stderr.

Набор проверок выпуска зависит от проекта задачи: у репозитория воркера (`opencode-worker`) — контракты,
проверка модели и статическая проверка дистрибутива (`npm run contracts`, `npm run smoke`,
`node check-distribution.mjs .`) без `tsc` и без деплоя сайта; у `tfc-plans` — старый набор
(lint, prettier, `tsc`). Автоматические push и `deploy:site` профиля site выключены до явного
`projects.tfc-plans.autoDeploySite: true`, иначе выпуск остаётся ручным. Автоматический merge/push `main` для любого проекта, включая сайт без деплоя,
включается отдельно: `projects.<id>.autoPushMain: true`. `autoDeploySite: true` по-прежнему разрешает
и Git-доставку, и деплой сайта. Без `autoDeploySite` флаг `autoPushMain` не разрешает деплой.
При автоматической доставке модель проверяет и коммитит изменения только в своём worktree, оставляет ветку
и рабочую копию контроллеру. После успешного завершения модели раннер сохраняет забытые изменения
локальным коммитом только в назначенной ветке. Ошибка сохранения или грязный worktree блокируют выпуск.
Контроллер повторяет проверки, сливает `--no-ff`, отправляет `main` и читает
точный SHA из origin. Отсутствие worktree не подтверждает проверки: отдельно сверяется наличие каждого
коммита в origin/main, без повторного push или деплоя. Репозиторий задачи определяется по полю `project` карточки dev-трекера
(задача из #695 — `opencode-worker`), а не только по общему `pullProject`.
Незакоммиченные (неигнорируемые) файлы основной копии — например, документ, записанный агентом после сдачи прямо в
неё, а не в свой worktree, — попытка перед проверкой чистоты переносит в свой каталог (`main-clone-stray/`, с теми же
относительными путями; ничего не удаляется) и пишет об этом в журнал и в dev-задачу. Дальше под тем же замком
запускается служба гигиены самого проекта — `node <основная копия>/scripts/workspaces.mjs --repair-main --apply --json`
(окружение попытки, таймаут 120 с): остатки снимка файлов она восстанавливает, чужое переносит в свой архив, и запуск
продолжается. Коды службы: `0` — чисто или вылечено, `2` — чужие правки, нужна пауза, любой другой — служба недоступна
или сломана. Пауза ставится только на `2` или непустой `unresolved` — в причине пути из отчёта; что восстановлено,
перенесено и куда архив — стадия `git/repair` журнала и запись в dev-задаче. Сбой службы и отсутствие режима
`--repair-main` в старом клоне оставляют действовать прежнюю проверку чистоты; нет `scripts/workspaces.mjs` — службы
нет, поведение тоже прежнее. Изменённые отслеживаемые файлы, которые служба не вылечила, по-прежнему ставят очередь на
паузу.
Несетевой сбой подготовки Git основной копии и отказ записи в origin до старта агента ставят всю очередь на паузу:
текущая задача остаётся в ожидании, лимит автоповторов не расходуется, возврата в «Надо» нет. Уже работающие агенты
не затрагиваются. После исправления — `ocw resume`; новая попытка повторно проверяет Git и запись. Сетевые ошибки
сохраняют обычное ожидание сети и автоповторы.
Если для нужного деплоя нет среды или доступа, агент обязан создать отдельную dev-задачу: что развернуть,
репозиторий/ветка/SHA или артефакт, назначение, команды, недостающие средства и способ проверки; связать с исходной
задачей и указать в отчёте. Отложенный деплой не объявляется выполненным.
Ошибку или ограничение, которое не устранить в рамках задачи (среда, доступ, установка, чужой сервис), агент
выносит в отдельную dev-задачу фикса (что ломается, на что влияет, пути решения, проверка), связывает её с
исходной и перечисляет в отчёте — ошибка без задачи фикса считается потерянной.

Очередь различает pending/running/completed/failed/cancelled/blocked. `completed` означает нормальное завершение
сессии; фактическое состояние разработки, выпуска и отложенные действия находятся в отчёте и dev tracker.
Неудачная попытка сохраняет worktree. Обычный повтор создаёт новую попытку с отдельными логами и новым worktree
и заново ставит задачу в очередь трекера (задача в `doing` у другого агента — повтор отклонён; своя задача в
`doing` сначала возвращается в `todo`, потом в очередь).
`retry ID --resume` (HTTP `POST /tasks/:id/retry {"resume":true}`) продолжает последнюю сохранённую сессию
в прежнем worktree и ветке, включая незакоммиченные файлы. Номер сессии сохраняется сразу после создания в `progress.json`, для старых попыток извлекается из журнала;
регистрация worktree, ветка и исходный коммит проверяются перед постановкой и запуском. Если worktree удалён
(задача отменена), он восстанавливается из архива отмены тем же кодом, что и отмена; отдельная команда
`ocw restore ID` делает это заранее. Если ветка изменилась, продолжение отклоняется. Новая попытка хранит
отдельный журнал и связь с предыдущей; агент получает указание сверить уже выполненные действия и закончить
оставшееся. Fetch/reset и пересоздание worktree при продолжении не выполняются.
Отмена идемпотентна: останавливает всю cgroup, сохраняет полный каталог (включая ignored/untracked) в tar.gz
и коммиты в Git bundle, затем удаляет зарегистрированный worktree. Ветка/архивный ref остаются доступны.
При ошибке сохранения worktree не удаляется. Архивы могут содержать секреты и зависимости: доступ только владельцу.
Отмена завершённой задачи не откатывает уже выполненные merge/push/deploy. Прерванную отмену нужно повторить.

SQLite lock запрещает второй daemon с той же БД даже на другом порту. После перезапуска API сверяет живые units
и результаты; попытка без результата становится failed, автоматически повторять неизвестные побочные эффекты нельзя.
Автоматические повторы ограничены `maxAttempts`, экспоненциальной задержкой с jitter и верхним пределом;
повторяются ошибки до внешних действий агента, кроме блокирующего сбоя подготовки Git основной копии и отказа записи в origin; недоступная сеть дожидается без расхода лимита
(см. «Попытки, журнал и диагностика»). После вызовов инструментов агента новая попытка не запускается — сетевой
сбой продолжается той же сессией, прочие сбои требуют ручного retry. Ввод ключа не нужен для постановки задач: до настройки
провайдера задачи blocked. Повтор одного и того же проваленного шага без прогресса автоматический повтор
отменяет, а ручной требует `--force`.
Внутри одной сессии три ошибки шага модели подряд без успешного шага или инструмента останавливают
автопродолжение. У исполнителя прерывается только его сессия; ведущий получает причину и указание
выбрать другого доступного исполнителя либо сообщить о блокировке. Сбой ведущего завершает попытку
с ошибкой. Повторно доставленные события не расходуют лимит; worktree и изменения сохраняются.
Молчащий исполнитель без активного инструмента ограничен `childIdleTimeoutMs` (10 минут): прерывается
только его сессия, ведущий получает причину. Полезный текст, рассуждение и новый шаг обновляют ожидание;
повторная доставка и служебные статусы его не продлевают. Выполняющийся инструмент ждёт собственного
ограничения времени; после его завершения отсчёт начинается заново.

## Code Mode для TFC

В новых стандартных попытках `tfc-plans` с установленным QuickJS воркер оставляет на
`tfc-pack-read` один инструмент `code`. OpenCode вызывает его через `execute` и
`tools["tfc-pack-read"].code({code: "return await item_get({id: 'minecraft:iron_ingot'})"})`.
Перед первым шагом воркер до 8 секунд ждёт подключения этого сервера через локальный API.
Если подключение не подтверждено, смотри журнал и используй shell MCP. Запись и dev остаются
отдельными. Пилоты, изолированные ordinary-задания, продолжения и явная inline-конфигурация
сохраняют свой профиль. Для отката задай `OCW_READ_CODE_ONLY=0` в окружении попытки.

## Самостоятельное обновление воркера

Обе команды `ocw admin update` и `ocw admin self-update` выполняют обновление через
[привилегированную службу](#привилегированная-служба-обновления), включая ожидание результата и проверку модели/ключа.
`self-update.sh` остаётся ручным root-входом к `update.sh`; из API и изолированного агента он не запускается.

## Проверка обновления воркера

Воркер умеет сообщать, что отстаёт от целевой версии: сравнивает свою версию (`package.json` рядом с кодом) с
целевой из конфигурации. Проверка локальная — ни сети, ни root, ни GitHub API; само обновление по-прежнему выполняет
владелец установки (`ocw admin update` / `update.sh`).

Раздел `workerUpdate` в `config.json` необязателен: без него всё работает как раньше, проверка выключена.

| Поле            | По умолчанию | Назначение                                    |
| --------------- | ------------ | --------------------------------------------- |
| `enabled`       | `false`      | Включение проверки                            |
| `targetVersion` | `null`       | Целевая версия (semver) или `null` — цели нет |
| `checkMs`       | `3600000`    | Период проверки, мс (час)                     |

Проверка идёт при старте воркера и затем раз в `checkMs` своим циклом (не блокирует очередь). Состояние видно в
`GET /status` и в снимке воркера в поле `update`: `enabled`, `targetVersion`, `checkedAt`, `current`, `latest`,
`available`, `message`, `error`. Если целевая версия новее текущей — `available: true` и сообщение
«Доступно обновление до X.Y.Z»; без цели или при выключенной проверке — `available: false`, `message: null`.
Ошибка проверки не роняет воркер: она попадает в `error`, `available` остаётся `false`.

## Авто-постановка следующей задачи

После успешного завершения задачи воркер может поставить в очередь следующую из списка (например, пакет
задач под EE Extras), чтобы не прокидывать 30 задач вручную:

- `ocw add-next [--current ID]` — поставить следующую задачу после указанной (или текущей running).
- `POST /tasks/next {currentDevId}` — тот же путь через HTTP API.
- Воркер вызывает это автоматически после каждого успешного завершения задачи (в `reconcile`),
  если трекер настроен. Задача, которая уже в очереди или выполняется, не ставится повторно.

## Тестовый изолированный воркер (контейнер)

Для проверки нового функционала без риска для рабочей службы есть изолированный тестовый воркер в Docker:

- `Dockerfile.test` — образ на Ubuntu 24.04 с Node 24, OpenCode CLI 2.1.4 и кодом воркера.
- `run-test-worker.sh` — скрипт управления: `build` (собрать образ), `start` (запустить
  контейнер на порту 8791 с `--network none`, отдельным сокетом и каталогом состояния), `stop`, `status`, `shell`.
- Контейнер изолирован: отдельный порт, `--network none`, ограничения памяти/CPU/PID, не пересекается с очередью
  master и рабочей службой `ocw`.

Docker требует доступа к `/var/run/docker.sock` (группа docker или sudo). Если недоступен — скрипт только
подготовит артефакты и укажет, что требуется админ-установка. Живая приёмка через Docker недоступна от
пользователя `ocworker` на home-server (нет прав на Docker socket); артефакты сохранены, блокировка зафиксирована
в dev-задаче #603.

## Ресурсы и обслуживание

При достаточной памяти MemoryHigh/MemoryMax/MemorySwapMax исполнения сняты (`infinity`), независимо от
потребления воркера и присутствия Minecraft. Старые `memoryHigh`/`memoryMax` в конфиге игнорируются.
Дефицит: MemAvailable < 3 GiB или memory PSI >= 10%. Возврат: MemAvailable >= 4 GiB, PSI < 5% и
15 секунд стабильного состояния. Низкий остаток swap сам по себе не включает ограничения.
При дефиците MemoryHigh всей cgroup рассчитывается как её текущее потребление плюс MemAvailable минус
резерв `minAvailableMiB` (минимум бюджета 256 МиБ). В него входят Java/Gradle и все потомки.
MemoryMax остаётся снятым, swap ограничивается `memorySwapMax` (256 МиБ); CPU снижается с 400% до 100%.
В обычном режиме swap также не ограничен. Низкие CPU/I/O приоритеты, чтение HDD 20M/s, запись 10M/s сохраняются.
Новые задачи ждут восстановления памяти. При MemAvailable < 1.5 GiB execution unit замораживается;
выход из заморозки требует восстановления до 3 GiB. Через 60 секунд критического дефицита попытка
останавливается с сохранением worktree. API остаётся доступным. Freeze не освобождает память;
чужие службы без собственных лимитов могут исчерпать RAM независимо от worker.

Сайт и диагностика показывают причину режима, бюджет и потребление группы. Переходы пишутся в журнал.
Диагностика, повторы подключения и снимки статуса не обновляют idle heartbeat: его двигают содержательные
события сессии. При дефиците памяти отсутствие такого прогресса ограничено `memoryIdleTimeoutMs` (5 минут),
при нормальном состоянии — `idleTimeoutMs` (1 час). Превышение останавливает попытку, сохраняя worktree.
Во время подтверждённого активного вызова стенда (`waitingForStand` в прогрессе попытки) действует обычный
`idleTimeoutMs` и при давлении на память: ожидание стенда не обрывается из-за сокращения лимита до пяти минут.
Общий предел исполнения и критическая защита памяти продолжают действовать; таймер сам по себе heartbeat не обновляет.

Датчик читает /proc, узнаёт Minecraft по настраиваемому `minecraftPattern`, исключает Java внутри ocw cgroups.
Ошибки чтения памяти блокируют новые запуски. Таймаут без вывода — 1 час, активного исполнения — 12 часов;
критическая заморозка не входит в активное время. Лог попытки ограничен 32 МиБ. Старые worktree и артефакты
автоматически не удаляются, очищать после разбора вручную. Не удалять control/queue.db при работающих units.

OpenClaw не является зависимостью. Его удаление — отдельный шаг владельца/установщика после проверки worker;
установщик не удаляет чужие службы и пользовательские данные автоматически.

## Прокси OpenCode

В `worker.env` можно задать `HTTP_PROXY`, `HTTPS_PROXY` и `NO_PROXY`. Они передаются дочерним процессам OpenCode
(включая его private server), а не службе очереди, systemd user manager или системному окружению.
Для HTTPS допустим HTTP CONNECT proxy с учётными данными в URL; файл хранится с правами 0600.
Для каталога и контрольного запроса NVIDIA срок включает очередь соединений, TCP, CONNECT, TLS, заголовки и тело ответа.
Повтор в пределах этого срока допустим только для безопасного чтения без байтов HTTP-ответа от провайдера.
Контрольный POST не повторяется. Редирект считается ответом текущего адреса; перехода на новый адрес нет.
В диагностике таймаут показывает этап, без учётных данных и текста ответа прокси.
`NO_PROXY` включает loopback и адреса TFC/Firebase/GitHub, которые должны ходить напрямую. Дочерние инструменты
агента наследуют эти переменные. Адрес прокси и его учётные данные редактируются в журнале попытки.

Собственные запросы worker к каталогу NVIDIA и контрольному запросу идут тем же прокси из `worker.env`: переменные
Node читаются при старте процесса, поэтому очередь поднимается без них, а прокси применяется к запросам worker
напрямую. Адреса из `NO_PROXY` обходятся.

## Провайдеры

Обращения к провайдеру моделей идут только через контракт (`providers.mjs`): реестр провайдеров
и адаптеры NVIDIA и FreeLLMAPI. Один перечень провайдеров хранится в реестре; `model-picker.mjs`
и `worker.mjs` не перечисляют провайдеры вручную. Поведение воркера не меняется: подбор модели,
тиры, фолбэк и снимок остаются как были. Ollama (#662) — отдельная задача, здесь не добавляется.

### Адаптер FreeLLMAPI

FreeLLMAPI (`freellmapi.mjs`, задача #671) зарегистрирован в реестре провайдеров как второй.
Шлюз FreeLLMAPI — подпровайдер: `subproviders()` возвращает шлюзы (`[{ id, label }]`), каждая
модель каталога получает `subprovider` — id шлюза, через который она идёт. Если шлюз модели
неизвестен, `subprovider` пуст (маршрут не выдумывается). Адаптер отдаёт:

- `catalog()` — модели с полями `key` (`freellmapi::<шлюз>::<модель>`), `model`, `label`,
  `contextLimit`, `subprovider`, `gatewayId`, `gateway` (доступность, причина, `quotaPoolId`,
  `limites`).
- `readiness()` — готова, если есть ключ и читается каталог.
- `check(model)` — контрольный запрос модели через роутер FreeLLMAPI.
- `quota()` — всегда `null`: единый ключ с доступом к `GET /v1/usage` воркеру не выдаётся
  (см. «Второй слот FreeLLMAPI»), квота не читается и не выдумывается.
- `limits(model)` — лимиты по шлюзу модели, если шлюз известен, иначе `null`.

Управление шлюзами (добавление/удаление) — не через API воркера: шлюз настраивает хозяин на
стороне FreeLLMAPI, worker обнаруживает шлюзы и их модели через `GET /v1/gateways`.

### Контракт провайдера

Каждый провайдер — объект с методами (подробность в `ProviderContract`):

- `id` — строка провайдера (`'nvidia'`, …).
- `subproviders()` — `[{ id, label }]`; у NVIDIA подпровайдеров нет — пустой массив.
- `catalog()` — `Promise<[{ key, model, label, contextLimit }]>`, ключи каталога провайдера.
- `readiness()` — `Promise<{ ready, reason }>`; различает готовность и «неизвестно».
- `check(model)` — `Promise<{ ok, latencyMs, error }>` — контрольный запрос одной модели.
- `opencodeConfig(model)` — блок для `opencode.json` (как `ensureOpencodeModel`).
- `quota()` — `Promise<{ limit, used, remaining, resetAt } | null>`.
- `limits(model)` — `Promise<{ rpm, tpm, contextLimit } | null>`.

Реестр: `register(provider)`, `listProviders()`, `getProvider(id)`. NVIDIA регистрируется в
конструкторе `Worker` (`providers.mjs`).

### Адаптер NVIDIA

`NvidiaProvider` — обёртка над функциями `model.mjs`; все вызовы `integrate.api.nvidia.com`
(каталог, контрольный запрос, прокси-туннель, чтение ключа) сосредоточены в адаптере. Вне адаптера
обращений к адресу провайдера нет.

### Ключ модели

Ключ модели — тройной: `провайдер::подпровайдер::модель` (функция `modelKey`). У NVIDIA
подпровайдер пуст, ключ выглядит как `nvidia::<модель>`. Разбор `parseModelKey` поддерживает новый
формат `provider::subprovider::model` и старый `provider:model` (обратная совместимость при чтении
`model_stats`).

### Хук телеметрии

Каждое физическое обращение к модели (контрольный запрос, начало, конец, токены, ошибка,
`Retry-After`) проходит через контракт и порождает событие телеметрии (спецификация `doc:118`,
уточнение #692):

```
{ id, at, kind: 'step' | 'probe', key, executor, devId, attempt, session, role,
  tokens: { input, output, reasoning, cacheRead, cacheWrite },
  durationMs, ttftMs, error: { class, status }, retryAfterMs }
```

Подписчик настраивается через `onTelemetry(fn)`. Пока подписчиков нет — хук только объявляется и
вызывается, ничего не хранит (хранение — задача #672).

### Телеметрия генерации и аналитика (#672)

Коллектор событий генерации (`collector.mjs`) подписан на `onTelemetry` и сохраняет каждое
физическое обращение к модели в локальную SQLite-таблицу `generation_events` (спецификация
`doc:118`):

- `schema_version`, `producer_id`, `event_id`, `event_type` (start/update/end),
  `occurred_at`/`received_at`, `project`, `task_id`/`task_revision`, `attempt_id`, `executor`,
  `config_json` (только несекретное),
  `session_id`/`parent_session_id`/`role` (ведущий, исполнители),
  `logical_request_id`, `physical_call_id`, `retry_index`,
  модель/субпровайдер/конечная точка, `origin` (live|probe|benchmark),
  `outcome`, `error_class`,
  токены `input`/`output`/`reasoning`/`cacheRead`/`cacheWrite` + `usage_semantics`,
  `reported_estimated`, `tokenizer_id`, `duration_ms`, `ttft_ms`,
  `first_answer_latency_ms`, `stream_duration_ms`, `decode_duration_ms`,
  `observation_source`, `observation_version`, `timing_json`.

Обычные запросы NVIDIA/main наблюдаются пассивно на общей границе live/replay `OpenCodeTree`.
`NativeGeneration` сохраняет только метаданные подтверждённых сессий дерева в ограниченный
`generation.json` попытки; демон забирает новые снимки при reconcile, в том числе до завершения задачи.
Это `origin=live`, `sampleKind=sdk-step`, источник `opencode-sdk`: один наблюдаемый шаг SDK,
а не доказанный физический вызов или транспортный повтор. `transportRetriesKnown=false`;
такие записи не входят в физическую надёжность, оценку качества, маршрутизацию и текущий внешний outbox.
Идентичность шага включает попытку, сессию и assistantMessageID; повтор live/replay не удваивает образец.

Для установленного OpenCode 2.1.4 dispatch берётся из `step.started.started`, конец тела —
из `step.streamed`, первое непустое содержимое — из живой text/reasoning/tool-input delta,
первый видимый ответ — из непустой text delta. Время событий SDK является временем наблюдения,
не сетевым или монотонным provider timing. `step.ended` включает ожидание инструментов и
не заменяет конец стрима. При пропуске эфемерных дельт replay оставляет TTFT/первый ответ/decode
неизвестными; полный текст ответа их не восстанавливает. Отказ и последующий шаг сохраняются отдельно;
без ID транспортного повтора связь между ними не утверждается. Ошибка инструмента не меняет исход модели.
Исходные тексты, reasoning, аргументы инструментов и сырые ошибки в снимок метрик не попадают.

`GET /stats` отделяет SDK-образцы от session/physical-call/probe, показывает n, время последнего
образца и p50/p95 задержек; отсутствующее usage и длительность у SDK остаются null.
`timingState`: unknown при отсутствии границы стрима, stale при отсутствии образцов сутки,
insufficient при n<20, иначе available. Эти состояния описывают покрытие измерений,
а не доказанное качество или сопоставимость нагрузок. TPS не вычисляется из числа чанков или
неизвестного пересечения output/reasoning. Старые строки при аддитивной миграции не получают выдуманных времён.

Идемпотентность гарантируется ограничением `UNIQUE(producer_id, event_id)` — повтор
live/replay не удваивает итоги. Токены суммируются в SQL (не в JSON одной строки), поэтому
дерево с двумя фактическими моделями даёт точные раздельные суммы по `model`/`endpoint`/`executor`.

События генерации по умолчанию остаются **только локально** в SQLite. Наличие модели,
URL или ключа не разрешает отправку. Для нового контура настройки оператора должны содержать
`ocwAnalyticsSendEnabled: true`, HTTPS-источник `ocwAnalyticsUrl` без пути и
точно совпадающий полный `ocwAnalyticsApprovedReceiver` с путём `/v1/analytics/events`.
Ключ берётся с сервера (`OCW_ANALYTICS_SERVICE_ROLE_KEY` или защищённая конфигурация), не публикуется.
Перенаправления запрещены. Без согласованного адреса или ключа записи локальны, новые
outbox-строки не создаются.

В согласованный outbox попадают только новые терминальные `live` события с точной попыткой
и исполнителем. Очередь привязана к receiver, хранит не более `ocwAnalyticsOutboxMax` строк
(жёсткий максимум 10 000) и действует 24 часа, в том числе для недоставленных событий.
Для новой отправки освобождается самая старая завершённая строка. Если весь лимит занят ожидающими
событиями, сохраняется только локальная метрика, без новой доставки. Пауза очереди задач
не отменяет обслуживание outbox. Старые `g1:`/legacy строки не сканируются для отправки и
не переписываются; смена адресата не переносит старые строки на другой адрес.
Speed probe и проверки доступности не отправляются этим контуром.

### Режим выбора модели

При заполненном `modelTier` включён режим ведущего: `ocw-advisor` принимает задачу, декомпозирует,
классифицирует подзадачи по сложности и последовательно делегирует реализацию штатным подагентам
`ocw-tier-s/a/b/c`. Ведущий также может понижаться по правилам исходного тира. За ним остаются
проверка изменений исполнителей, итоговые проверки, документация и выпуск. Исполнители работают
в уже созданном worktree, не берут задачи и не коммитят/публикуют самостоятельно; вложенное делегирование
запрещено их permissions. Системные инструкции ведущего требуют записать классификацию в dev tracker.

Перед запуском worker формирует четыре назначения исполнителей, используя ту же таблицу переходов,
и добавляет профили в глобальный OpenCode config, сохраняя чужие настройки. Недоступные назначения
удаляются, а ведущему разрешены только существующие `ocw-tier-*`. Ведущий запускается явно через
`--agent ocw-advisor`; модель ведущего передаётся через `--model`, модели исполнителей — в профилях.
Назначения и причины переходов видны в статусе и журнале попытки; до запуска вся матрица записывается
в dev-задачу. Ход реального делегирования виден в потоке инструментов OpenCode (`subagent`).
Это штатная агентная декомпозиция, а не отдельный детерминированный планировщик: качество классификации
и соблюдение границ поручений требуют приёмки ведущим.

При `modelTier: "S" | "A" | "B" | "C"` worker использует статическую таблицу и порядок переходов из
[MODEL-TIERS.md](MODEL-TIERS.md). Это отдельный режим: `model` хранит последний успешный выбор,
`modelSource` применяется только без `modelTier`. Для следующих задач на Super VL установить `modelTier: "S"`.
Перед выбором проверяются каталог NVIDIA и контрольный ответ каждого разрешённого кандидата; одного наличия
в каталоге недостаточно. Произвольные chat-модели вне таблицы не выбираются.
Проверка идёт в фоне: первый успешный кандидат сразу разрешает запуск, остальные пробы не задерживают
очередь, наблюдение за текущей попыткой и публикацию снимков. Повторный запрос проверки присоединяется
к уже начатой. На холодном старте сохранённая строка модели не заменяет успешную пробу; свежий отказ
выбранной модели отменяет прежнее подтверждение. Общий срок ограничивает новые пробы и принятие результатов;
уже отправленный запрос завершается по собственному транспортному таймауту. После остановки результаты
не меняют выбор и конфигурацию.

В снимке `activity` показывает проверку моделей (с фактическим прогрессом), провайдеров, обновления воркера
или OpenCode. Обновление считается выполняющимся только при подтверждённом активном задании службы
обновления, известном API; внешнее ручное обновление без такого задания автоматически не определяется.
Исчезновение PID во время обхода `/proc` пропускается как обычное завершение процесса; ошибки чтения
общих показателей памяти сохраняют защитную остановку.

`ocw status` и `ocw model` показывают `requestedTier`, `selection` (фактический тир, направление и причины
отказа кандидатов), `waiting`. Перед запуском выбор пишется в dev-задачу и журнал попытки (`tier-selection`).
Если уведомление не доставлено, запуск ждёт. Нет допустимых моделей или каталог недоступен — очередь ждёт
без расходования попыток; `paused: true`, `model.waiting: true`. Проверка повторяется через минуту и по
`ocw model --check`; доступ вернулся — очередь продолжает работу автоматически. Ручная `ocw pause` остаётся
отдельной: восстановление модели её не снимает. Работающая попытка использует свой снимок конфигурации.

Без `modelTier` сохраняется прежний режим: модель из актуального каталога провайдера
`GET https://integrate.api.nvidia.com/v1/models`, проверка раз в `modelCheckMs` (15 минут) и по
`ocw model --check`. Пустой `model` выбирается автоматически из предпочтений, затем coding/chat;
сохранённая модель остаётся, пока есть в каталоге. При `modelSource: "manual"` отсутствующую модель
не заменяют; при `auto` выбирают доступную с контрольным запросом. При недоступности каталога этот
совместимый режим сохраняет настройку и показывает предупреждение.

Ключ берётся из `NVIDIA_API_KEY` в `worker.env` или учётных данных OpenCode; в журнал он не попадает.
Прокси — `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` из `worker.env`.
Проверки без внешних API: `npm run smoke`, `npm run contracts`; они используют временные каталоги и локальные фикстуры.

## Инстанс исполнителя

Инстанс исполнения — модуль `instance.mjs` (класс `Instance`) на стороне OCW, без импорта pack server. Он принимает задачу, ведёт её от приёмки до запуска попытки и выпускает события потока (`accepted`, `started`, `session`, `step`, `finished`). Обращения к провайдеру собраны в одном методе (`chooseProviderModel`) — точка перехода на контракт провайдера (#670); пока используются текущие вызовы `model.mjs`.

Конфигурация инстанса:

```
{
  id, label, role: 'main' | 'test', provider, harness: 'opencode',
  modelPolicy: { tiers, allowed }, maxTasks,
  state: 'idle' | 'working' | 'paused' | 'offline' | 'error',
  current: { devId, attempt, startedAt } | null
}
```

- `role: 'main'` — основной инстанс (NVIDIA, тир S, поведение как прежде). `role: 'test'` — тестовые инстансы (карточка #681).
- `provider` — один провайдер, от которого инстанс зависит. Основной — `nvidia`.
- `maxTasks` — одна задача на инстанс; раздача по слотам и `activeByProvider` выражаются через инстансы.

`worker.mjs` создаёт инстанс на провайдер (`this.instances`, основной — NVIDIA). Все пути запуска, включая
`tick()` с одним или двумя провайдерами, проходят через `worker.launch(task, provider)` → `Instance#start`.
Результаты подбора моделей передаются отдельно от строки `config.model`: инстанс получает актуальную матрицу
проверок, а попытка — её снимок `modelDelegation`. Без успешного кандидата своего провайдера задача ждёт
без создания попытки и расхода лимита; непрошедшие проверку кандидаты не создают профилей исполнителей.
Функции `readProgress` и `REASONS` вынесены в `instance.mjs`. Внешние поля снимка сайта не меняются.

Реестр инстансов и адресация (#680), тестовые инстансы (#681) и другой агент (#682) — отдельные карточки, не здесь.

## Оценка исполнителя (#683)

Оценка исполнителя (executor) для распределения задач считается по `executorConfig + harness + taskProfile`
и сложности, а не по общей средней по модели. Для каждого исполнителя (провайдер + harness + версия конфига)
и task bucket (профиль задачи) отдельно:

- **first-pass acceptance** — доля задач, подтверждённых приёмкой с первой попытки (production evidence #696);
- **regression/reopen** — доля возвратов после приёмки;
- **retries** — среднее число попыток на задачу;
- **queue/tool/model time** — время в очереди, в инструментах и у модели;
- **tokens/cost/time per accepted result** — токены, цена и время на один принятый результат;
- **CI/coverage** — прохождение проверок и покрытие.

Источники: telemetry #672 (`generation_events`: модель/endpoint/исполнитель/роль, исход, токены,
длительность, `retry_index`, `origin`) и исходы задач из трекера (`attempt_results`: `outcome`, `attempts`,
`firstAccepted`, `regressed`). Модуль `executor-assessment.mjs` собирает сырьё (`collectExecutorMetrics`)
и считает итоговую оценку (`assessExecutor`).

Неизвестное не превращается в 0/100: без данных — статус `insufficient` (`null`, не ноль), мало наблюдений —
`provisional`, устарело — `stale`, достаточно — `measured`, с `n`, `coverage`, `confidence` и `dataAsOf`.
Качественные gate по профилю задачи (doc:118): обычное code — `QlocalLower≥70` и `Rlower≥90`, сложное/ведущий/
review — `QlocalLower≥80` и `Rlower≥95`. Утилитарная функция `U` по профилю (`code`/`interactive`/`review`/
`research`) с весами из doc:118; отсутствующий компонент не нормируется в 100.

Оценки участвуют в decision trace #763 (`executorTrace`: кандидаты, отказы с причинами, выбранный/fallback,
`policyVersion`, `dataAsOf`, неопределённость) и передаются в Supabase через analysis adapter #761
(`AnalysisClient#deliverExecutorSummary`). Статус `done` без evidence не даёт ложного преимущества исполнителю.

Локальная проверка: `node smoke-executor-assessment.mjs` (6 сценариев, без сети).

## Арена итеративного улучшения (#688)

Арена — несколько участников улучшают свои решения в раундах, победителя определяет контур приёмки,
а не человек: проверка хозяином не нужна — после борьбы между агентами проверка третьего ничего не даст.

### Формат разбора чужого решения

Каждый участник читает решения соперников (только чтение) и расписывает разбор в файле `arena-review.md`
рядом со своим решением:

```markdown
## Разбор решения участника <имя>

### Дефекты

- `файл:строка` — описание дефекта; доказательство: команда, вывод, строка журнала.
- `файл:строка` — описание дефекта; доказательство: команда, вывод, строка журнала.

### Находки

- `файл:строка` — что можно перенять; доказательство: команда, вывод.
- `файл:строка` — что можно перенять; доказательство: команда, вывод.

### Что перенять в своё решение

- `файл:строка` — конкретный фрагмент или подход; доказательство: команда, вывод.
```

Пункт без доказательства — `unverified`, а не пройден. Своё решение участник не разбирает.

### Цикл раундов

Раунды повторяются до `arenaMaxRounds` (по умолчанию 3) или пока решения не перестают меняться.
В каждом раунде:

1. Разбор — каждый участник читает решения соперников и пишет разбор с доказательствами.
2. Улучшение — участник правит своё решение: закрывает дефекты, переносит находки соперников.
3. Приёмка — ветка участника проходит контур приёмки (#696): все тесты и юзкейсы, включая e2е;
   вердикт по каждому пункту.

Журнал задачи показывает раунд и счёт изменений.

### Правило победителя

Победитель — решение, прошедшее приёмку полностью. При равенстве — меньше токенов и времени;
без голоса модели. Если никто не прошёл — задача возвращается в «Надо» с выводами в журнале.

### Выдача победителя

Победитель выпускается обычной релизной стадией его ветки. Статус «Проверка» не ставится.
`main` меняется только выдачей победителя; задача не попадает в «Проверку».

### Итог арены

Раунды, разборы, вердикты, победитель и причина — в журнале задачи, на pack-сервере и в оценке
исполнителей (#683).

### Сессия выводов арены (#689)

После прогона арены ведётся сессия выводов: инстансы предлагают правки скилов и инструкций
независимо, затем получают чужие предложения и критикуют их; выживает то, что не опровергнуто.
Вывод оформляется по формату:

- наблюдение — одно предложение;
- доказательство — разбор раунда из арены (файл, строка, команда, вывод, цитата из сессии);
- предлагаемая правка — файл и текст, с diff;
- ожидаемый эффект.

Выжившие предложения оформляются dev-задачами с diff и ссылкой на прогон арены; они выполняются
обычным порядком — проверками и слиянием, отдельного одобрения хозяина нет. Повторяющиеся по
одной теме выводы склеиваются со счётчиком повторов. Ни один файл инструкций не меняется вне
отдельной dev-задачи. Реализовано в модуле `arena-conclusions.mjs` (`ArenaConclusion`,
`ArenaConclusionsSession`) и закреплено в системном промпте ведущего (`advisor.mjs`).

## Второй слот FreeLLMAPI

Второй провайдер — FreeLLMAPI: отдельный слот со своей моделью, ключом и сессией. По умолчанию он выключен
(`freellmapiEnabled: false`), поэтому worker работает как раньше: только NVIDIA, один слот. Старый конфиг без
этого поля остаётся только-NVIDIA — обратная совместимость, правки на существующих хостах не нужны. Все поля
конфига опциональны:

| Поле                         | По умолчанию            | Назначение                                                                                  |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------------------------------- |
| `freellmapiEnabled`          | `false`                 | Включение второго слота                                                                     |
| `freellmapiUrl`              | `http://127.0.0.1:3001` | Базовый URL FreeLLMAPI: https или http на loopback                                          |
| `freellmapiKey`              | `''`                    | Прежний способ задать ключ исполнителя. Предпочтителен `FREELLMAPI_API_KEY` из `worker.env` |
| `freellmapiCatalogTimeoutMs` | `45000`                 | Таймаут каталога моделей                                                                    |
| `freellmapiControlTimeoutMs` | `120000`                | Таймаут контрольного запроса                                                                |
| `freellmapiCheckMs`          | `900000`                | Период перепроверки каталога и модели                                                       |
| `freellmapiCooldownMs`       | `60000`                 | Пауза между попытками после сбоя: защита от повторного расхода своего бюджета               |
| `freellmapiModelTier`        | `A`                     | Тир слота: только A, B или C                                                                |

Ключи. Исполнителю FreeLLMAPI выдаётся отдельный client-profile inference ключ (`sk-cp-…`): он работает только на
инференс-эндпоинтах и не видит чужой расход. Unified key (с доступом к `GET /v1/usage`) остаётся только у
диспетчера — в worker, в окружении исполнителя и в снимках состояния его быть не должно. Ключ исполнителя живёт
вне Git: задайте `FREELLMAPI_API_KEY` в `worker.env` (0600), без копирования в `config.json`.
Если переменная в файле не задана или пуста, поддерживается прежнее поле `freellmapiKey` в `config.json` (0600).
Если заданы оба, используется `worker.env`. Для включённого слота выбранный ключ должен быть не короче 16
символов. При передаче окружения ключ получает только слот FreeLLMAPI; значения ключей не выводятся в
диагностические снимки и журналы.

Порядок включения. Второй слот включают только после живой приёмки, отдельной dev-задачей: сначала развёрнутый
FreeLLMAPI и выданные ключи, затем проверка каталога и контрольного запроса, затем `freellmapiEnabled: true`.
Живой приёмки сейчас нет — ни FreeLLMAPI, ни ключей; до неё флаг остаётся `false`, и заявлений о том, что слот
работает или что он выгоднее NVIDIA, делать нельзя.

Изоляция. Условие включения слота — отдельное окружение исполнителя: своя `agentHome` (по умолчанию
`<agentHome>/freellmapi`, переопределяется `freellmapiAgentHome`) со своими `HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME`,
свой набор секретов (только client-profile ключ) и своя сессия OpenCode; ключ NVIDIA и unified key в окружение
слота FreeLLMAPI не должны попадать. Общими с NVIDIA остаются только код воркера и его очередь.
Основная копия проекта у слотов общая: её подготовка и подготовка выпуска идут по очереди под общим замком
(см. «Исполнение и отмена»).

Тиры. Слот FreeLLMAPI получает тиры A, B и C; обязательный S остаётся у NVIDIA — FreeLLMAPI не претендует на
S-задачи (см. [MODEL-TIERS.md](MODEL-TIERS.md)).

Выгода не объявляется. Скорость, качество и стоимость второго слота не измерены: любое сравнение с NVIDIA —
гипотеза до измерений на одинаковых задачах.

### Учёт квотных пулов, резервы, shadow/canary

Все квотные пулы (NVIDIA, FreeLLMAPI и другие) учитываются в store: `quotaSnapshot()` возвращает для
каждого пула `limit, used, remaining, source, trust, observedAt, ttlMs, expired, activeReservations, unknown`.
`unknown` означает, что лимит неизвестен или недоверен — это не 0 и не бесконечность, а «неизвестно»:
при неизвестном остатке применяется консервативная политика (высокобюджетные задачи не берутся на
FreeLLMAPI). При исчерпании (`remaining <= 0`) пара не допускается к подбору.

Снимок пулов публикуется в `GET /status` (поле `quotaSnapshot`), поэтому сайт/#763 видит известный/оценочный/
неизвестный остаток, общий пул, расход и активные резервы. Те же данные подаются в маршрутизацию через
`providerQuotas()` → `taskPairs()` → `eligiblePairs()` → `selectAssignment()` (#763). Отдельного (второго)
планировщика квот не создаётся: `quotaSnapshot` — это данные для принятия решений существующей маршрутизации, а не планировщика. Резерв квоты оформляется до старта задачи (`reserveQuota` в store, этап 3) и освобождается
или фиксируется фактическим расходом при завершении (`settleQuota`/`releaseQuota`).

Shadow/canary: включение второго слота FreeLLMAPI и смену тира моделей сопровождают параллельным наблюдением
обоих слотов без претензии на выгоду — любое утверждение о преимуществе FreeLLMAPI над NVIDIA требует
измерений на одинаковых задачах.

## Зонд скорости моделей (#673)

Зонд скорости моделей — ручной стрим-бенч по разрешённым chat-моделям. Автозапуск не настроен.
Он работает обёрткой, без агентских инструкций, в паузе между задачами и расходует квоту в пределах бюджета.

### Что меряет

На каждый прогон по модели отправляется стрим-запрос фиксированной длины
(`max_tokens` = `speedProbeMaxOutputTokens`, `temperature: 0`, `stream: true`) и замеряются:

- **TTFT** — время до первого токена (первый непустой фрагмент reasoning или content, не транспортный chunk).
- **first answer** — время до первого content chunk (для reasoning моделей отдельно от reasoning chunk).
- **decode TPS** — générated tokens / (последний содержательный фрагмент − первый токен), только если известны токены, границы и положительный интервал.
- **end-to-end TPS** — générated tokens / (конец − отправка запроса).
- **Полная длительность** запроса.

Токены не считаются из chunks — `usageSemantics = 'estimated'`, значения оценочные. Запрос всегда fresh HTTP, без кэша.

### Конфигурация

Все поля в `config.json` (секция верхнего уровня):

| Поле                        | По умолчанию      | Назначение                                    |
| --------------------------- | ----------------- | --------------------------------------------- |
| `speedProbeEnabled`         | `true`            | Разрешить функциональность зонда              |
| `speedProbeManualOptIn`     | `false`           | Явно разрешить расход ручными прогонами       |
| `speedProbeIntervalMs`      | `3600000` (1 ч)   | Резерв для будущего расписания                |
| `speedProbeMaxTokens`       | `2000`            | Бюджет токенов на один прогон по всем моделям |
| `speedProbeMaxDailyTokens`  | `10000`           | Суточный бюджет токенов                       |
| `speedProbeMinRuns`         | `3`               | Минимум прогонов на модель для n              |
| `speedProbeTtlMs`           | `86400000` (24 ч) | TTL измерения                                 |
| `speedProbeMaxOutputTokens` | `512`             | Потолок токенов выхода на запрос              |

Перед каждым запросом резервируется настроенный потолок **выходных** токенов, включая прерванные запросы. `dailyUsed` — такой резерв в памяти процесса, не глобальная квота аккаунта и не фактическое потребление провайдера. По умолчанию запросы не выполняются.

### Ручной запуск

Команда через API требует Bearer token, отдельный opt-in выбранного слота, глобальную паузу очереди и отсутствие активных попыток:

```
POST /model/probe/main
POST /model/probe/freellmapi
```

Путь `/model/probe` сохраняет прежний alias для main, которому нужен `speedProbeManualOptIn: true`. Для FreeLLMAPI нужен отдельный opt-in `speedProbeFreeLLMOptIn: true`, готовая выбранная модель и ключ его профиля. Используется не более одной выбранной модели на слот, без сканирования каталога; резервы независимы, конкурентные прогоны запрещены. Если upstream gateway не доказан, он остаётся неизвестным.

Ответ — сводка прогона: `{ ran, skipped, tokensUsed, results: [...] }`.
Если в этот момент выполняется рабочая попытка, запуск пропускается (`skipped: true`) — зонд не прерывает задачи.

### Где смотреть результаты

- `GET /status` — поле `speedProbe` с последними показателями по моделям (last measured, ttft, tps, n, TTL, бюджет).
- Публикуемый снимок воркера для сайта содержит это же поле `speedProbe`, с независимыми значениями `byExecutor`.
- Защищённые `GET /model/probe/main` и `GET /model/probe/freellmapi` читают историю только выбранного слота (`?limit=1…100`, по умолчанию 20); снимок несёт последний сохранённый результат каждого слота.
- История скорости пишется отдельно в `speed_probe_samples`. В ней есть запрошенная модель, фактическое имя только если оно пришло в SSE, ID физического запроса, TTFT/первый ответ, обе TPS, факт ошибки и пометка оценочных токенов. Не смешивается с `generation_events`, outbox, качеством и маршрутизацией. Исходные ответы, ключи и внутренние URL не сохраняются.

## Задачи по стенду на этом же сервере

Параметры `hostContext`, `workflowRepo` и `standRepo` передаются каждому агенту вместе с фактическим hostname.
На home-server worker знает о существующем Minecraft Stand под пользователем master, его read-only SDK и отдельной очереди.
Клон исходников ядра — `/var/lib/ocworker/agent/projects/minecraft-stand`, отдельный allowlist-проект `minecraft-stand`.
Задачи SDK выполняются в его собственном worktree по его AGENTS.md. Общие TFC навыки и dev tracker доступны из
TFC clone; его MCP Git-команды не применяются к внешнему репозиторию.

Живая приёмка идёт через **мост отправителя** (`TFC_STAND_TARGET`, `kind: bridge`): `stand_runtime`, `stand_jobs`,
`stand_submit`, `stand_wait`, `stand_log`, `pack_client`, `addon_stand`, `schematic_print_check` работают через него
сами, без SSH к master и без доступа к приватному socket/CAS. Видны только задания этого отправителя; чужое
задание не читается и не отменяется. Установленный SDK, очередь и права master — не агента: он не меняет
службы, конфиги и права. Отказ инструмента с текстом — факт: строка сохраняется, повторяется другим маршрутом
(shell MCP ↔ `npm run stand-queue`), и только потом фиксируется блокировка.

### Самопроверка стенда и ложные блокировки

Перед запуском агента runner сам выполняет `stand_runtime` и `stand_jobs` тем же путём, что и агент
(`scripts/mcp-call.mjs tfc-pack …`, один повтор на инструмент). Результат пишется в журнал (стадия `stand`,
событие `self-check`) и в `stand-preflight.txt` попытки, а в промпт идут **факты как есть**, без пересказа.
Так «стенд недоступен» перестаёт быть догадкой модели: у неё перед глазами результат проверки.

Если попытка заявила недоступность стенда, хотя самопроверка прошла и ни один стендовый инструмент не вызывался,
попытка не считается успешной: в журнал пишется `stand/false-blocker` со строкой заявления, а следующая попытка
продолжает ту же сессию с фактами проверки и прямым указанием выполнить инструмент. Заявление с выполненным
вызовом (и его точной строкой отказа) остаётся законным итогом.

### Допуск задач и подготовка зависимостей

Карточка трекера передаёт `workerMayTake` (отсутствие поля означает `true`). Запрещённые задачи
не забираются из очереди, а сервер повторно проверяет допуск перед стартом. При выборе заблокированной
задачи воркер вызывает `prepareDependencies(devId)` адаптера, затем перечитывает полный порядок и
забирает добавленные карточки до запуска. TFC-адаптер использует `POST /dev/tasks/:id/prepare`.
Сервер атомарно вставляет незавершённых предшественников и цель в начало очереди, сохраняя порядок
остального хвоста; завершённые зависимости пропускает. Запрещённая, занятая, отменённая, удалённая
задача или цикл дают отказ без перестановки. Отказ откладывает цель без расхода попытки; отсутствие
capability адаптера не заменяется локальной перестановкой. Подготовка не переводит задачи в работу:
запуск первой проходит обычную проверку владельца, поколения очереди и выполненных предшественников.

## Профили самостоятельных проектов

Для первого подключения используйте [приёмку точного маршрута проекта](docs/project-registration-acceptance.md).

`projects.<имя>.profile`: `site` (только `tfc-plans`), `worker`, `preparation`, `npm-library`.
Без поля используются `site` для сайта, `worker` для `opencode-worker`, `preparation` для остальных.

- `preparation`: не запускает npm ci до агента, чтобы позволить исправить ещё не самостоятельные workspace-пакеты. Кандидат проверяется собственным `check` либо `lint`, если они объявлены, синтаксисом изменённых JS/JSON и `git diff --check`. Публикация npm и production-доставка запрещены.
- `npm-library`: установка зависимостей в изолированном worktree, обязательные `npm run check` и `npm pack --dry-run --ignore-scripts`. После проверки — merge/push, без публикации npm и без деплоя сайта.
- Проверки выпуска выполняются в worktree кандидата. Сайт и сам воркер сохраняют специализированные проверки.

В `config.json` можно задать `trackerCommand` — массив аргументов установленного CLI/MCP трекера, например `['node', '/installed/tools/mcp-call.mjs', 'tfc-plans-dev']` (в JSON нужны двойные кавычки). Иначе используется явный `workflowRepo` для существующей TFC-интеграции. Самостоятельные профили не запускают игровую самопроверку стенда и не требуют исходников сайта для сборки.

### Остатки предыдущих попыток в основной копии

Основную копию готовим под общим замком проекта. Сторонние файлы, правки и индекс не перемещаем, не передаём
проектному `--repair-main --apply`, не восстанавливаем по одному лишь совпадению с произвольным Git-объектом.
Без подтверждения любая грязная копия останавливает подготовку без удаления. Проверки чистоты при расхождении main и после подготовки подмодулей
сохраняются.

Владелец может предоставить **только из защищённого operator config** `projects.<slug>.ownedMainCleanup`:
`{ version: 1, repo, worktree, baseHead, sourceCommit, sourceTree, files: [{ path, sha256, fingerprint }] }`.
`repo` и `worktree` — канонические абсолютные пути той же рабочей копии Git, а предыдущий worktree — уже
подтверждённая попытка под `.claude/worktrees/ocw-…`. Источник — проверенный манифест именно обслуженной
попытки, а не текущий dirty diff, возраст файла или данные от модели. Отпечаток inode/режима/размера/времени/родителей можно снять через
`observeOwnedMainFile(repo, path)` из `main-clone-cleanup.mjs` только в момент уже подтверждённого происхождения.
Эта функция также возвращает необязательное поле `permissions`: точный режим, который может лишь сужать права
группы и остальных относительно режима Git. При восстановлении эти ограничения сохраняются. Записи версии 1
без `permissions` по-прежнему требуют точного соответствия исходному режиму Git.
Старым попыткам без таких доказательств
нельзя приписывать происхождение задним числом.

Раннер сначала сверяет план без записи; обе версии, режимы, SHA-256 и индекс каждого пути проверяются, любая
незнакомая правка останавливает весь план. Перед каждой заменой ещё раз проверяет текущий путь и байты, оставляет
исходные байты в приватном каталоге текущей попытки. Ссылки, hardlink, gitlink, следы Git-операций и чужие пути
не восстанавливаются. Сервисный замок предназначен для процессов воркера; не редактируйте его клон параллельно.
После обслуживания владелец убирает устаревшее разрешение; повтор на чистом клоне ничего не делает.

Неизвестный или отсутствующий `project` блокируется с исходным именем, без замены на сайт. Старые pending/blocked fallback-записи без попыток при сверке получают точный project из трекера с сохранением идентификатора, порядка и поколения. Записи с попытками при несовпадении проекта требуют явной миграции; running не переназначаются.

В снимке очереди `waiting` публикуется точный `project`, а `reason` берётся из текущего `blockedReason`; последняя ошибка служит запасным значением, когда текущей блокировки нет.

### Ограниченный пилот второго слота FreeLLMAPI

По умолчанию пилот выключен. Для новых наборов задайте `freellmapiEnabled`,
`freellmapiModelTier` (A/B/C), `freellmapiModelAllowlist: ["auto:ocworker-free"]` и
`freellmapiPilotContractVersion: 2`. В `freellmapiPilotDevIds` допускаются 2–6 разных числовых ID;
обычная очередь NVIDIA исключает только эти ID и сохраняет свой порядок.
Для каждого ID в `freellmapiPilotFiles` нужны точный `project`, от 1 до 12 утверждённых
tracked файлов Markdown, проверенный `prompt` до 2 КиБ и один новый `expectedFile`
(имя файла .md без каталога). Старый конфиг из двух ID без `expectedFile` остаётся
читаемым как v1; если указан любой новый контракт, обязательны результаты для всех ID.
Карточка и её заметки модели не отправляются; ключ профиля передаётся только через worker.env.
Внешний шлюз должен сам закреплять за именованным маршрутом согласованный бесплатный профиль.
Второй слот сохраняет параллельность в одну задачу.

Для них оценивается только
согласованный объём документации, а не выполнение всей карточки. Входные файлы
занимают не более 64 КиБ на задачу, отдельный unit ограничен пятью минутами;
до 12 шагов и до 1536 выходных токенов на запрос OpenCode.
После 429 сохраняется пауза `Retry-After`, без вызова другой
модели или передачи задачи в NVIDIA. На каждую задачу не более одного запуска модели. Автоповтора нет; новая постановка
через трекер допустима только после подтверждённого сбоя до запуска модели.
OpenCode получает отдельный HOME и копию только разрешённых обычных tracked
документов из одного зафиксированного локального коммита HEAD зарегистрированного
клона. Ветку и рабочее дерево не создаём, `fetch`, очистку и любые изменения
основной копии не делаем. Нет Git-метаданных, symlinks, shell/MCP и ключей публикации. Проверки
выполняет ревьюер: модель не запускает сборки или деплой и ничего не сливает.
В v2 успешный выход модели без непустого UTF-8-файла не считается результатом.
Проверяются обычный файл без ссылок, до 16 КиБ и 200 строк, отсутствие дополнительных файлов и
неизменность входных документов. При нарушении попытка считается неудачной и не повторяется автоматически.
Проверенный результат остаётся в `pilot-review-*` в папке попытки для ручного ревью;
производственные ветки не обновляются и следующая задача автоматически не
ставится. Это ограничение возможностей OpenCode, а не изоляция произвольного
кода на уровне ОС.

Выключить можно флагом `freellmapiEnabled: false`, после проверки, что второй слот
закончил активную попытку.

### Назначение исполнителя для ждущей записи

Серверный API `PUT /queue/:queueId/executor` принимает `devId`, `queueGeneration`,
`expectedRevision`, `executorId` и UUID `requestId`. Доступ только через штатную
авторизацию API без браузерного Origin. Успех возвращает `ok`, `queueId`, `devId`,
`queueGeneration`, `executorId`, `queueAssignmentRev` и `requestId`. Повтор
того же запроса возвращает сохранённый результат; несвежая версия, другая
постановка, несовместимый исполнитель или уже созданная попытка дают 409.

В `waiting` отдельно публикуются `requestedExecutorId` (`shared`, `main`
или `freellmapi`), `queueAssignmentRev` и `queueGeneration`. Это намерение,
а не занятый слот: `shared` оставляет штатный подбор, FreeLLMAPI разрешён
только для явно утверждённого пилота v2 по документации. Если FreeLLMAPI
отключён, такие записи не переходят к обычному агенту. Назначение не меняет
порядок очереди, настройки паузы и историю попыток.

### Доверенный снимок UI (#971, отключён без разрешения)

Контроллер может прикрепить один синтетический снимок к точной завершённой попытке.
Для постоянного доступа владелец добавляет в защищённый config массив `trustedScreenshotAccess`.
Каждое правило содержит ровно `project`, `devId`, `fixtureId` (`freellmapi-mobile`, `freellmapi-mobile-loading`, `freellmapi-auth-emulator` или
`worker-dashboard`) и `manifestSha256`. Правило действует только на этот проект и задачу;
контроллер связывает запрос с фактическим UUID, поколением очереди и номером попытки.
По умолчанию список пуст. Существующее точное одноразовое правило имеет приоритет.

Для удержания systemd unit владелец отдельно утверждает короткий canary и
задаёт в защищённом config `trustedScreenshotCanary` с целыми значениями
`runtimeSeconds` (1–300), `memoryMiB` (256–4096) и `swapMiB` (0–1024).
Настройка действует только вместе с точным разрешением снимка выше; по
умолчанию удержание и доверенная съёмка отключены. Обычные задачи без точного
разрешения сохраняют прежние лимиты и жизненный цикл. systemd ограничивает
время всей cgroup (нужен systemd с `ExitType=cgroup`), в том числе когда
основной процесс завершился раньше ребёнка или контроллер не подтвердил
identity. Пересчёт давления не сбрасывает жёсткие лимиты памяти и swap.
После истечения времени неизвестный unit не усыновляется и не останавливается
по имени; перед откатом дождитесь или вручную разберите все удержанные
units в отдельном окне, не прерывая текущие попытки.

Для `freellmapi-auth-emulator` требуется отдельный манифест и отдельный выпуск брокера.
Брокер проверяет закрытый экран, гостя, игрока, администратора и выход через Firebase Auth и
Firestore Emulator внутри изолированной сети. PNG администратора 1440×1200 выдаётся после всех проверок.
Предел ожидания брокера для этого сценария — 80 секунд, для прочих — 20 секунд.
Срок одноразового разрешения ограничивает ожидание дополнительно.

Одна попытка получает один снимок. Парная проверка FreeLLMAPI использует две штатные задачи:
#982 — `freellmapi-mobile` (готовый экран), #1006 — `freellmapi-mobile-loading` (состояние загрузки).
Оператор разрешает каждый сценарий отдельным правилом для соответствующей задачи и закреплённого
SHA манифеста. Повторный запрос с другим сценарием не заменяет снимок существующей попытки.
Оба сценария требуют установленного защищённого сервиса с тем же манифестом и поддержкой этих ID;
обновление контроллера само по себе сервис не обновляет.

Для одноразового доступа по-прежнему поддерживается `trustedScreenshot`: `project`, `devId`, `queueId` (UUID),
`generation`, `attempt`, `fixtureId` (`freellmapi-mobile`, `freellmapi-mobile-loading`, `freellmapi-auth-emulator` или `worker-dashboard`),
`manifestSha256` и `expiresAt` (epoch ms; не более суток вперёд при использовании).
Задание, результат модели и сеть сайта не могут задавать это разрешение.

Контроллер обращается напрямую к `/run/ocw-screenshot/capture.sock` после успешного выхода
подтверждённого systemd unit. Перед отправкой он сохраняет уникальный запрос в SQLite;
потерянный ответ не запускает повтор. Требуется отдельный сервис, который проверяет
peer credentials контроллера и точный cgroup, защищает сокет, проверяет закреплённый manifest
и изолирует Chrome. Путь сокета недоступен runner, но не заменяет проверку peer credentials.

Проверенный PNG (до 1 MiB) хранится в защищённой БД воркера и доступен только на
`GET /tasks/:queueId/attempts/:attempt/trusted-screenshot` с существующей авторизацией воркера.
Отсутствие доверенной съёмки не меняет исход попытки и не вызывает старый Chrome-скрипт.

### Общий пул: ограниченный профиль обычной работы FreeLLMAPI

Операторский [канал доверенных наблюдений квоты](docs/trusted-quota.md) доступен через
`ocw quota show` и `ocw quota refresh SOURCE`. По умолчанию источников нет;
получение наблюдения не меняет legacy routing и не разрешает запуск.

Без защищённой настройки поведение очереди не меняется. Для проекта из общего
пула владелец может явно задать `projects.<slug>.ordinaryFree` с полями
`profile: "ordinary-local-code-v1"`, `dataPolicy: "public-source-and-card"`,
`route` (точный именованный `auto:<name>`), `sourceCommit` (утверждённый локальный
HEAD), `files` (до 32 явно разрешённых путей) и `requiredTools` (по необходимости
`read`, `edit`, `glob`, `grep`; чтение и правка обязательны).
Включать только для проектов, у которых постановки и указанные файлы публичны.
Эта настройка не считывается из текста карточки, а новый ID задачи заранее
указывать не нужно. Тир, квота, статус, поколение и явное назначение сохраняются.
Обычный NVIDIA не меняется; Markdown-пилот не переключается в новый режим.

Отдельная проверка доказывает, что точный шлюз реально возвращает вызов инструмента.
Перед открытием модели нужен атомарный `executorAdmission` в трекере и свежий
подписанный снимок активного слота; прежний сервер отклоняет запуск.
Модель получает ограниченную копию утверждённого коммита, публичный заголовок и
текст карточки, но не её вложения, окружение, заметки и закрытые инструменты.
Результат — локальный `ordinary-review.json` для ручной проверки, без пуша,
деплоя, закрытия карточки или автоматической смены слота после выполнения.
Задачи, требующие запуска shell, тестов через пакетные скрипты, внешнего
MCP, закрытых данных, инфраструктуры или публикации, этот профиль не покрывает.

Для отдельной низкорисковой приёмки доступен профиль
`bounded-docs-review-v1`: только до шести проверенных Markdown-файлов (суммарно
до 32 КиБ), `requiredTools: ["read", "edit"]` и явный `expectedFile` для
единственного локального Markdown до 60 строк. Маршрут уже должен быть в
`freellmapiModelAllowlist`. Карточка должна иметь подтверждённые сервером
`kind: "docs"` и `area: "public-docs-review"`, которые сверяются повторно перед
атомарным захватом конкретной ревизии. Заголовок и текст не могут присвоить класс.
Это узкое правило C, не перекалибровка тира обычной разработки. Без метки карточка
не получает новых прав; помеченный обзор не проваливается в обычный запуск с
публикацией. Неизвестная квота и неясный исход старой попытки удерживают запуск.
Новый запуск по новой постановке допустим только после доказанного сбоя до
модели; завершённый или уже начатый прошлый пилот не переигрывается.

Чистый [контракт общего bounded admission](docs/bounded-executor-admission.md)
позволяет отдельно проверить scope и точные допуски двух синтетических исполнителей.
Он не подключён к рабочему запуску и не заменяет `ordinaryContract`, резерв или CAS.

### Закреплённый Tailnet-маршрут трекера

Необязательный защищённый параметр `trackerPrivateRoute` содержит ровно
`origin` (точный HTTPS origin из `TFC_PACK_URL`), `ipv4` (адрес узла
Tailnet из 100.64.0.0/10) и `port` (порт HTTPS на этом узле).
Контроллер и runner используют его для JSON и SSE без DNS-переопределения,
перенаправлений или резервного публичного маршрута. Имя HTTP Host и TLS SNI
остаются исходными; сертификат проверяется как обычно. Неверная конфигурация
блокирует трекер, а отсутствие параметра сохраняет старое поведение.

### Оконные пассивные измерения

`GET /stats/passive` и поле `passiveStats` опубликованного снимка содержат SDK/live измерения
за [asOf−24ч,asOf), 7 и 30 дней по occurred_at. Повторное чтение с тем же сырьём
и asOf даёт те же распределения; позднее событие учитывается следующим пересчётом.
Это пересчёт из локального сырья, а не сохранённые агрегаты или watermark pipeline.
Группы разделены по проекту, исполнителю, модели, роли и версии OpenCode. У каждой
задержки есть n, eligible, coverage; p95 при n<20 неизвестен. Число попыток не равно
числу независимых benchmark cases. Физические повторы, шлюз и TPS с неизвестной
семантикой токенов остаются неизвестными; эти данные не участвуют в dispatch.
Снимок ограничен 30 группами каждого окна и 48 КБ на пассивный раздел с явным truncated. Внешний outbox не меняется.

### Метрики ожидания общего пула

`queueMs` — ожидание от первого наблюдения логической готовности текущего поколения:
сняты зависимости и сетевой блокер, наступил `notBefore`, проект и допуск владельца
подтверждены. Занятость слота не сбрасывает этот момент; новый блокер сбрасывает.
Время сохраняется в SQLite и переживает рестарт.
Маркер `queueTiming: "observed-ready-v1"` отличает эти измерения от старого
ожидания с момента постановки. Старые `queueMs` без маркера не входят в новую выборку
и p50/p90; сохранённая история не переписывается. Старые даты готовности не восстанавливаются
по возрасту записи; `enqueuedMs` отдельно отражает возраст записи до первого старта.
`activeMs` и `wallMs` остаются отдельными измерениями; p50/p90 сопровождаются размером выборки.

Сборщик метрик применяет явно переданные фильтры проекта, модели, harness, класса задачи,
профиля исполнения и версии конфигурации. Неизвестная принадлежность исключается из выбранной
когорты. Агрегаты генераций без этих измерений не приписываются выбранному классу или профилю.
Успех runner, проверка, доставка и приёмка учитываются отдельно; отсутствие доказательства
остаётся неизвестным. Эти метрики не управляют раздачей задач.

При подборе нескольких слотов занятые в текущем плане записи исключаются и из альтернатив; нехватка задач не создаёт дубликат или цикл. Проверка готовности Ollama выполняется отдельно, а синхронный фильтр читает только её свежий кэш. Изоляция окружения сохраняет ключ NVIDIA только в его собственном слоте, а точный список моделей FreeLLMAPI сохраняется при подборе тира.

### Удержание systemd-результата доверенного снимка

Только точное разрешение снимка заранее создаёт привязку проекта, dev-задачи, UUID очереди, поколения и попытки
в защищённой SQLite. Такой unit получает `RemainAfterExit=yes`; обычные задачи сохраняют прежний lifecycle.
Контроллер после запуска сохраняет boot ID, InvocationID, ExecMainPID и monotonic start timestamp.
Отсутствующую identity после рестарта контроллер не восстанавливает догадкой.

Для снимка необходимы текущий допуск, совпавшая identity, loaded active/exited, MainPID=0, системный exit0,
успешный runner result, отсутствие отмены и живых потомков. Runner не может подставить квитанцию.
После сохранённого результата очищается только собственный подтверждённый invocation; намерение очистки
записывается до stop. Перезапуск завершает очистку исчезнувшего unit только по этому намерению и отсутствию процесса.
Отзыв допуска запрещает capture, но не уборку уже завершённого собственного unit. Неопределённый запрос
брокеру не повторяется. Linux-проверка `node test/trusted-unit-linux.mjs` требует отдельную systemd user-сессию
и использует синтетический Node runner, без браузера, production или живой очереди.

При временном отказе первоначального inspect контроллер ограниченно повторяет подтверждение только внутри
исходного запуска. Требуется фиксированная ExecStart-команда; для потерянного ответа запуска дополнительно
проверяется argv живого PID. После рестарта неизвестная invocation не усыновляется. Успешный runner result
сохраняется независимо от недоступного PNG: неподтверждённая привязка и необходимость ручного разбора уборки
записываются в защищённую trusted_unit_diagnostic. Уборка по одному имени unit запрещена.
Перед откатом на выпуск без retention оператор сначала дожидается завершения и подтверждённой уборки всех
retained units. Неопределённые записи разбираются по сохранённой identity/boot/результату без повторной съёмки;
до окончания этого drain откат не выполняется.

### Объективные офлайн-кейсы качества (#1013)

`ocw quality catalog` выдаёт версионированный набор `ocw-objective-smoke` и его hash:
ограниченное исправление оператора суммы с фиксированными проверочными входами,
форма JSON-вызова инструмента и выполнение точной инструкции на русском.
Это три узких кейса, не проверка общего качества программирования и не рейтинг модели.

`ocw quality evaluate --file run.json --db acceptance.db` проверяет уже записанные ответы,
не вызывает модели, не запускает инструменты или код ответа. Путь SQLite обязателен: для
изолированной приёмки указывают новую временную БД, не файл работающего воркера.
Формат входа: schemaVersion=1, runId, sourceKind=synthetic|recorded, datasetHash из catalog,
provenance {project,executor,requestedModel,harness,harnessVersion,configHash,sourceRevision},
cases [{caseId,logicalRequestId,calls:[{physicalCallId,retryIndex,outcome,startedAt,endedAt,
actualModel,httpStatus,errorClass?,response?}]}]. Времена — epoch ms; неизвестные actualModel
и httpStatus — null. Ответ response обязателен для completed; при сбое разрешён частичный ответ только для вычисления hash, без оценки качества. Для failed обязательна
категория timeout|rate-limit|network|server|tool|unknown; cancelled хранится отдельно.
Повтор допускается только после failed; retryIndex непрерывен от нуля.

Вердикт проверяется независимо от переданного адаптером балла. В локальных таблицах
objective_quality_runs/calls сохраняются версии, происхождение, hash ответа, проверки
и отдельный исход каждого физического обращения; текст ответа не сохраняется.
Идентичный replay идемпотентен; повтор runId с иным содержимым отклоняется.
`ocw quality show RUN_ID --db acceptance.db` читает вердикт с историей обращений.
Транспортный сбой оставляет качество unverified, а не превращается в провал ответа.
Первый отказ не стирается при успешном повторе. Неполный набор явно имеет неполное покрытие.

Авторизованные GET /stats/quality и /stats/quality/:runId читают тот же локальный формат;
снимок публикует только счётчики qualityCases. Эти таблицы отделены от generation_events,
пассивных окон, outbox и маршрутизации. Импорт recorded — заявление вызывающего, а не
доказанная атрибуция живого вызова: provenanceStatus=caller-recorded-unverified.
qualityMeasured=false и modelQualityScore=null сохраняются для всех офлайн-импортов.
Живой запуск с доверенной границей физических вызовов и подтверждённой атрибуцией,
интеграция такого запуска с benchmark pipeline и реальные оценки модели отслеживаются в #1013.
Существующие demo-adapters не становятся независимыми проверками от наличия этого импорта.

Повторяемая изолированная приёмка: `QC_REPO="$PWD" node test/quality-offline-acceptance.mjs`
(или `npm run test:quality-offline`). Это 20 групп проверок штатного CLI и локального API;
временные HOME/SQLite и исходные ответы удаляются также при ошибке. Папка evidence содержит
только синтетические вердикты, журнал, provenance с SHA/хешами и квитанцию cleanup.
Процедура и граница synthetic/live — [quality-offline-acceptance](.claude/skills/quality-offline-acceptance/SKILL.md).

### Журнал изолированного benchmark runner (#1013)

`ocw quality fixture --file scenario.json --db acceptance.db --run-id fixture-1`
поднимает собственную заглушку на 127.0.0.1 с временным портом и проверяет три кейса
через реальные HTTP-попытки. Адрес живой модели, ключи, proxy-env и redirect не используются;
никаких внешних endpoint или режимов live в этой команде нет.

Сценарий: schemaVersion=1, timeoutMs=20…1000 (по умолчанию100), maxRetries=0|1
(по умолчанию1), cases — объект с тремя id из `quality catalog`. Значение каждого id —
массив из1–2 ответов. Ответ имеет kind=response|timeout|partial-timeout|disconnect|oversize;
для response доступны status, model, content. Содержание — данные заглушки, не исполняемый код.

Runner создаёт physicalCallId, пишет start до отправки, dispatch при ClientRequest.finish, затем end с исходом HTTP,
хешем наблюдённого тела, wireBodyComplete/observedBytes, длительностью monotonic, фактическим model из ответа и вердиктом
проверяющего кода по тому же наблюдённому output. Только временное тело в памяти
передаётся evaluator; в SQLite нет текстов запросов/ответов. Проверяющий код не принимает
балл из ответа или флаг независимости из входного JSON. Запись start — намерение, не доказательство отправки. attempts считает намерения,
physicalCalls — попытки с dispatchObserved; это передача запроса локальному transport,
не подтверждение обработки провайдером. HTTP-ответы учитываются отдельно.
Журнал и контекст сохраняются
в objective_quality_capture_runs/journal, итог — в существующие objective_quality_runs/calls.

429/5xx/network/timeout могут повториться один раз; остальные исходы не повторяются.
Отмена прерывает текущий запрос и следующие кейсы. Это политика фикстуры, не политика
провайдера с квотами или Retry-After. Replay завершённого runId не отправляет HTTP-запросы;
смена конфигурации отклоняется. Незавершённый runId не переигрывается автоматически.
`ocw quality recover RUN_ID --db acceptance.db` строит итог только из журнала:
недостающий end остаётся unknown/interrupted без выдуманного времени завершения.
Восстановление отклоняется, пока процесс владельца журнала существует; неизвестный PID не трактуется как остановка.

Импорт evaluate не может занять ID журнала runner. Журнал находится на доверенной
стороне приложения; защита от произвольной модификации SQLite оператором не заявляется.
provenanceStatus=runner-observed-fixture подтверждает наблюдение runner за HTTP-фикстурой,
не качество модели: sourceKind=synthetic, qualityMeasured=false и modelQualityScore=null.
Счётчик runnerObservedFixtureRuns публикуется отдельно внутри qualityCases.
Подключение реального transport с бюджетом и подтверждение живого качества остаются в #1013.

`ocw quality pipeline-fixture --file scenario.json --db acceptance.db --run-id ID`
подключает тот же изолированный runner к штатному benchmark pipeline. Вердикт pipeline
читает сохранённый журнал; дополнительный smoke не отправляет запросов. Контракт,
fixture-only происхождение и граница с provider transport — [bench/CONTRACT.md](bench/CONTRACT.md#объективная-http-фикстура-в-штатном-pipeline).

### Шов наблюдения HTTP-ответа (#1013)

`quality-http-observation.mjs` задаёт `ocw-http-observation-v1`: доверенный transport
передаёт в журнал только `{ termination, httpStatus, wireBody }`. termination —
eof|timeout|cancelled|network|oversize; тело — Buffer до 32768 байт. При отсутствии
HTTP-статуса bytes отсутствуют, eof требует статуса. Входные output/score/model,
provenance и иные производные поля отклоняются. Разбор ограниченного UTF-8/JSON,
извлечение output/actualModel, классификация и оценка принадлежат приложению.
Сам модуль не открывает сеть, не принимает URL/ключи и не запускает код ответа.

Контекст capture journal фиксирует версию и hash decoder до отправки. Завершение
с HTTP-статусом требует предшествующего dispatch; каждая физическая попытка всё так
же получает отдельный ID, а retries используют классификацию записанного исхода.
`physicalCallCountBasis=observed-transport-handoff` означает наблюдение
ClientRequest.finish, не подтверждение обработки провайдером. actualModelSource —
response-body-reported либо unknown: строка model из ответа не является проверенной
атрибуцией провайдера. Новые поля не превращают фикстуру в живое качество.

Replay с другим decoder hash отклоняется. Recovery исторического контекста без
нового контракта оставляет его version/hash/boundary неизвестными, а не присваивает
текущую версию задним числом. Отсутствующий end остаётся unknown/interrupted.
Payload по-прежнему не сохраняется: только hashes, метаданные и вердикт. JSON-импорт
recorded остаётся недоверенной записью и не получает observer provenance.

Реализация ограничена OpenAI-подобными JSON и SSE собственной HTTP-фикстуры.
Adapter seam проверяет форму и соответствие производных полей bytes, но не способен
доказать физическое происхождение bytes, предоставленных произвольным кодом.
Наблюдатель должен принадлежать доверенному родителю; данные дочернего adapter таким
правом не обладают. Provider transport и его разрешённая живая приёмка
остаются в #1013; admission и лимиты bounded speed probe не меняются.

Сценарий фикстуры может выбрать responseFormat=openai-json|openai-sse (JSON по умолчанию).
Формат фиксируется до send в capture context; raw observation не может переключить его.
SSE ограничен одним choice index=0, текстовым content, необязательным reasoning_content
(не участвует в objective output), терминальным finish_reason=stop и событием [DONE].
Поддерживаются UTF-8, LF/CRLF, comments и многострочный data. Максимум1024 frame-boundaries
и32768 bytes, формат не выбирает endpoint или credentials. Missing DONE/stop, length,
malformed frames, tool_calls и несколько choices оставляют качество unverified.
Даже полный корректный текст в частичном потоке не становится passed. Конфликт model
между frames даёт actualModel=null/modelAttributionConflict=true, а не первый/последний
model. Reasoning не смешивается с content и не повышает оценку. Decoder hash включает
исходник SSE-разбора. Fixture kinds sse-missing-done|sse-model-conflict|sse-malformed|sse-length
доступны только с responseFormat=openai-sse. Живой transport должен отдельно проверять
identity/status/headers и общий бюджет; SSE decoder такого допуска не выдаёт (#1013).

JSON-ответ с явно указанным finish_reason, отличным от stop, также не получает
objective оценку (truncated-response), даже если content случайно содержит валидный JSON.

## Перенос вложения оператором через TaskService

Команда работает с локальным файлом на компьютере оператора. Архив попытки можно подготовить
через прежний `ocw export`, затем доставить файл на компьютер оператора. Путь с удалённого
демона сам по себе не передаёт байты. Перенос выполняется явно и не меняет статус задачи.

```sh
ocw artifact upload /exports/attempt.tar.gz --artifact-url https://ocw.example --task-ref tfc:pack/pack:42 --artifact-token-file /private/ocw-artifact.token
```

Серверу нужна реализация #1119 с отдельным правом `ocwa_…`. Ревизия tfc-server `2cac59f`
ещё не содержит этот маршрут. При 403/404 операция завершается отказом, перехода к Pack нет.
Адрес и файл токена указываются явно. Переменные OCW_URL, OCW_TOKEN и настройки Pack для этой
команды не используются. Токен не передаётся демону, runner или в результат команды.
Право охватывает все вложения адаптера, поэтому его хранит оператор, а не исполнитель одной задачи.

Клиент до сетевого запроса отклоняет файл с буквальным значением ключа в байтах или имени,
включая файл ключа, его ссылки и копии. Принимает непустой файл до 8 МиБ, отправляет SHA-256 и сверяет квитанцию по TaskRef,
имени, размеру и хешу. После POST повторно читает содержимое через отдельное право и проверяет
размер и SHA-256. В результате `verified=true` подтверждает байты, но не завершение задачи.
При потере ответа или неверной квитанции запись могла состояться. Автоматического повтора POST
нет. Оператор сверяет сохранённые вложения отдельно до решения о повторе. Ошибка чтения после
записи также сохраняет неопределённость доставки, локальный файл не удаляется.

Явно подключаемый [независимый наблюдатель процесса](docs/supervised-process-witness.md) проверяет один запуск Linux по защищённой конфигурации владельца. Подключение к планировщику, проверка результата работы и установка требуют отдельной приёмки.

The explicit default-off [root supervisor broker](docs/supervised-broker.md) reserves one runner lane and dispatches only after an independently provisioned consume permit. It provides no production permit generator or automatic activation.

The explicit default-off [root reservation observer](docs/supervised-reservation-observer.md) gives a separate UID a fresh read-only snapshot of mechanical root reservation facts. It grants no launch, exclusion lease or effect approval.

The explicit root-only [dispatch permit preparation](docs/supervised-dispatch-permit.md) verifies a generic TaskService HTTPS consumed-receipt response and publishes one protected permit. It does not activate or start an executor.

The separate manual [release permit preparation](docs/supervised-release-permit.md) combines canonical closed history with an exact root-held drained or cancelled-unused attempt. It prepares acknowledgement only; broker release remains an explicit signed operation.
