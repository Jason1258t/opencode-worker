# OCW: SandboxBackend исполнения dev-задач и три границы isolate (результат задачи #814)

Обоснованный выбор готового основания для dev-песочниц и границы их исполнения. Исследование проведено по плану doc:129: одна сравнительная матрица + один сквозной прототип. Production и активные попытки не менялись.

Документ перенесён из `tfc-plans/docs/state/ocw-sandbox-backend.md` (коммит результата #814 `b6425a9e`). В `tfc-plans` внутренний документ ошибочно опубликован вместо `opencode-worker`; там оставлена только ссылка на этот файл при необходимости.

## 0. Три границы исполнения

Песочницы принадлежат исполняющему воркеру. Ниже зафиксированы три независимые границы, которые не смешиваются:

| Граница                                  | Что входит                                                                                                                                                                       | Кем управляется                                                                                             | Граница против                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **Локальный worker/runtime**             | opencode-worker, systemd user unit `ocw`, hardened systemd-executor, dev-песочницы (`ocw-proto-<taskId>-<attemptId>.service`), worktree, защищённые пути (`protected-paths.mjs`) | Исполняющий владелец воркеру (`ocworker`)                                                                   | Не является OCW server; не отдаёт HTTP на `127.0.0.1:8791`  |
| **Независимый OCW server**               | `tfc-ocw.service` (`User=tfcocw`, `PORT=8791`, `HOST=127.0.0.1`, `DATA_DIR=/var/lib/tfc-ocw`), план доставки в `tfc-plans/docs/plans/ocw-deploy.md`                              | Отдельная служба, свой пользователь `tfcocw`                                                                | Не запускает задачи воркеру, не управляет песочницами задач |
| **Внешние исполнители целевых операций** | Профильные агенты (по мотивам Agency Agents: frontend, security, performance), их текст инструкции, операции site/CLI/addon/worker                                               | Получают текст инструкции, но не права; действия валидируются до запуска (аналогично `protected-paths.mjs`) | Произвольный SSH/shell/systemctl через мост не допускается  |

Полномочия сервиса ограничены операциями SandboxBackend. Текст агента ≠ полномочия.

## 1. Сравнительная матрица готовых песочниц

Проверено по коду (клонированы репозитории, прочитаны README/ARCHITECTURE/VALIDATORS), а не только по описанию.

| Критерий                       | Paperclip                                                                                              | Agency Agents                                                  | OpenSandbox                                                                                                     | DevPod                                                                                    | Docker rootless (усиление текущего)                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| **URL**                        | github.com/paperclipai/paperclip                                                                       | github.com/msitarzewski/agency-agents                          | github.com/opensandbox-group/OpenSandbox                                                                        | github.com/loft-sh/devpod                                                                 | docs.docker.com/engine/security/rootless                                                         |
| **Проверенная версия**         | master (декабрь 2026)                                                                                  | master (декабрь 2026)                                          | main (декабрь 2026)                                                                                             | main (декабрь 2026)                                                                       | Docker 29.8.1                                                                                    |
| **Лицензия**                   | MIT                                                                                                    | MIT                                                            | Apache-2.0                                                                                                      | MPL-2.0                                                                                   | Apache-2.0 (Docker)                                                                              |
| **Что это**                    | Control plane для команды AI агентов (задачи, орг-чарт, бюджеты, trust-policy, tool-access, approvals) | Коллекция определений профильных агентов (промпты), не runtime | Готовый backend песочниц: lifecycle API, JS SDK, Docker/Kubernetes/Firecracker, egress policy, Credential Vault | Клиент-only инструмент для devcontainer-сред, provider-модель, нет серверной защиты хоста | Контрольный вариант лёгкого backend на systemd + контейнеры                                      |
| **Sandbox-изоляция**           | Нет (оркестратор, не среда выполнения)                                                                 | Нет (определения агентов)                                      | Да: контейнеры, Kata, Firecracker microVM, gVisor, PeerPods, сетевые политики, egress                           | Контейнеры через devcontainer, изоляция уровня контейнера                                 | Да: systemd user unit + ProtectSystem/ProtectHome/PrivateTmp/NoNewPrivileges + InaccessiblePaths |
| **Lifecycle API**              | Задачи агента, не песочницы                                                                            | Нет                                                            | Да: create/inspect/renew/pause/resume/snapshot/delete, OpenAPI specs, SDK (Py/JS/Kotlin/Go/C#)                  | Нет (клиент создаёт среды через провайдеры)                                               | Нет (unit-level)                                                                                 |
| **JS SDK**                     | Нет                                                                                                    | Нет                                                            | Да (@opensandbox/sandbox)                                                                                       | Нет                                                                                       | Нет                                                                                              |
| **Локальный запуск без root**  | Нет (требует Docker, Postgres)                                                                         | N/A (определения)                                              | Docker backend требует root к Docker сокету; на этом хосте Docker недоступен без root                           | Клиент-only, но требует Docker backend                                                    | Да: systemd user units работают без root                                                         |
| **Безопасность хоста**         | Встроена RBAC/budgets/trust                                                                            | N/A                                                            | Встроена: egress policy, Credential Vault, изоляция runtime                                                     | Нет (фокус на удобство dev, не на защиту хоста)                                           | Частично: systemd hardening есть, но ReadWritePaths открывает весь репозиторий и общий agentHome |
| **Обслуживание**               | Тяжёлое: Node + React + Postgres + Docker, own control plane                                           | N/A (определения)                                              | Среднее: Python FastAPI + Docker/Kubernetes                                                                     | Низкое: клиент Go, но нет серверной части                                                 | Низкое: усиление существующего systemd executor                                                  |
| **Стоимость внедрения**        | Высокая (новая платформа, второй task manager)                                                         | Низкая (копировать определения агентов)                        | Средняя (новый сервер + SDK, но готовый lifecycle)                                                              | Низкая (клиент), но не решает защиту хоста                                                | Низкая (усиление имеющегося)                                                                     |
| **Подходит для офиса агентов** | Да (источник контрактов: роли, бюджеты, approvals)                                                     | Да (источник определений профильных агентов)                   | Частично (песочница, не офис)                                                                                   | Нет                                                                                       | Нет                                                                                              |

**Вывод:** geen единого готового решения, которое закрывает и песочницу, и офис агентов "из коробки". Paperclip — источник контрактов офиса (задачи, роли, бюджеты, trust-policy), но не песочница. OpenSandbox — готовый backend песочниц, но требует Docker с root-доступом, что недоступно на этом хосте без прав root, и не решает "офис агентов". Усиление текущего systemd-executor исполняющего воркеру — минимальный и рабочий путь для песочниц без root.

## 2. Выбор

**Базовый выбор:** минимальное усиление текущего systemd-executor исполняющего воркеру (systemd user unit + hardened executor) как SandboxBackend для dev-песочниц. Paperclip и Agency Agents используются только как источник контрактов офиса (роли, бюджеты, trust-policy, определения профильных агентов), а не как устанавливаемая платформа. Установка Paperclip/OpenSandbox целиком отложена — не требуется для текущего этапа.

Причины отказа от альтернатив:

- **Paperclip**: требует PostgreSQL, Docker с root, eigene control plane — избыточно для dev-песочниц; второй task manager не нужен (уже есть dev tracker). Используем только как источник идей контрактов.
- **OpenSandbox**: Docker backend требует root к Docker сокету (на хосте недоступен пользователю ocworker); Kubernetes — ещё сложнее; не решает офис агентов. Может быть рассмотрен позже при наличии root и отдельного хоста.
- **DevPod**: клиент-only, нет серверной защиты хоста, не даёт изоляции попыток друг от друга на уровне хоста.
- **Daytona**: публичный проект больше не поддерживается (по README), оставлен только как пример.

Ограничения (не скрыты под обещанием абсолютной безопасности):

- systemd user unit не даёт полной сетевой изоляции (PrivateNetwork игнорируется systemd-user).
- ReadWritePaths открывает запись в каталоги попытки — защита от ошибки агента, не от враждебного кода.
- protected-paths.mjs — страховка от ошибки, не граница безопасности.
- Worktree с общей .git-ссылкой сам по себе границей безопасности не является.

### Устранение пробелов выбора

Ограничение текущего пользователя (`ocworker` без прав root, без Docker-сокета, без отдельного хоста) не равно непригодности штатной установки другого runtime. Отказ от OpenSandbox и Paperclip на этом этапе обусловлен отсутствием root и избыточностью для dev-песочниц, а не тем, что эти решения принципиально непригодны. При наличии root и отдельного хоста OpenSandbox может быть пересмотрен; при наличии PostgreSQL и Docker — Paperclip. Базовый выбор (усиление systemd-executor воркеру) остаётся временным и обоснованным для текущего этапа; он не закрывает путь к другому runtime в будущем.

## 3. Доказательство изоляции на контрольном ресурсе

Контрольный ресурс — файл `/etc/hostname`, доступный пользователю `ocworker` вне sandbox (чтение разрешена). Внутри sandbox с `InaccessiblePaths=/etc:/var/lib:/opt:/usr` и `ProtectSystem=strict` запись в него отказывается.

Воспроизводимая проверка (от имени `ocworker`, без root):

```bash
# Контрольный ресурс доступен пользователю вне sandbox:
cat /etc/hostname          # → home-server (чтение разрешена)

# Песочная оболочка с теми же ограничениями, что у SandboxBackend:
systemd-run --user --unit=ocw-iso-write \
  --property=ProtectSystem=strict \
  --property=InaccessiblePaths=/etc:/var/lib:/opt:/usr \
  --property=NoNewPrivileges=yes \
  --property=PrivateTmp=yes \
  /bin/sh -c 'echo "test" > /etc/hostname 2>&1; echo "write_exit=$?"'
```

Фактический результат (выполнено 2026-12-17 на home-server):

```
# вне sandbox
$ cat /etc/hostname
home-server

# внутри sandbox (unit ocw-iso-write.service)
Dec 17 06:50:49 home-server systemd[6485]: Started ocw-iso-write.service ...
Dec 17 06:50:49 home-server sh[3721931]: /bin/sh: 1: cannot create /etc/hostname: Permission denied
Dec 17 06:50:49 home-server sh[3721931]: write_exit=2
```

Изоляция подтверждена: вне sandbox пользователь `ocworker` читает `/etc/hostname` штатно, а внутри unit с ограничениями SandboxBackend запись в тот же ресурс завершается с `Permission denied` (EACCES), код 2. После проверки unit останавливается:

```bash
systemctl --user stop ocw-iso-write
systemctl --user reset-failed
```

Артефакты воспроизведения прилагаются к задаче в dev tracker (выводы команд выше + `systemctl --user show ocw-iso-write --property=LoadState,ActiveState,SubState,Result`).

## 4. Прототип (временно, вне репозитория)

Выполнено в `/tmp/opencode/ocw-814-prototype/` (не в репозиторий TFC, не коммитится). Воспроизводимые команды:

```
# 1. create — создать изолированную песочницу для попытки
node sandbox-backend.mjs create <taskId> <attemptId> <repoPath> <branch>

# 2. prepare — подготовить среду (отдельные HOME/XDG_CACHE_HOME/sandbox cache)
node sandbox-backend.mjs prepare <taskId> <attemptId>

# 3. run — запустить задачу в systemd user unit с enhanced isolation
node sandbox-backend.mjs run <taskId> <attemptId>

# 4. collect — собрать результаты (артефакты, журнал, состояние unit)
node sandbox-backend.mjs collect <taskId> <attemptId>

# 5. destroy — уничтожить песочницу (остановить unit, убрать worktree и каталоги)
node sandbox-backend.mjs destroy <taskId> <attemptId>

# Selbstтест всего цикла
node sandbox-backend.mjs selfcheck
```

Проверено в прототипе (selfcheck + test-ops):

- Create → prepare → run → collect → destroy — весь цикл работает.
- Отдельные workspace/home/cache на попытку; HOME и XDG_CACHE_HOME изолированы.
- Разрешённая операция (запись в свой workspace) выполняется.
- Read-only доступ к контрольному ресурсу (/etc/hostname) работает.
- Запрещённые операции (запись в /etc/hostname, /opt/minecraft-stand, /usr/bin/*) отказываются с EACCES.
- Падение задачи (crash) обрабатывается: unit завершается с Result=exit-code, collect фиксирует состояние.
- После destroy все каталоги песочницы удалены.

## 5. SandboxBackend — контракт

### 5.1 Интерфейс

```
create({ taskId, attemptId, repoPath, branch }) → meta
prepare({ taskId, attemptId }) → { env, dirs }
run({ taskId, attemptId, inputJson }) → { unit, started }
collect({ taskId, attemptId }) → { meta, state, journal, artifacts, artDir }
destroy({ taskId, attemptId }) → { removed, taskId, attemptId }
```

- `meta` содержит статус, пути (taskDir, attemptDir, sandboxDir, workspaceDir, homeDir, cacheDir, artDir), время создания, branch.
- `inputJson` — произвольный ввод задачи, передаётся в sandbox-runner.
- `state` — LoadState/ActiveState/SubState/Result/ExecMainStatus из `systemctl --user show`.
- `journal` — хвост журнала unit (`journalctl --user -u <unit>`).

### 5.2 Изоляция

Каждая попытка получает:

- собственный systemd user unit `ocw-proto-<taskId>-<attemptId>.service`;
- отдельные каталоги: taskDir (управление), attemptDir (вход/выход), sandboxDir (home+cache), workspaceDir (worktree репозитория), artDir (артефакты);
- `ProtectSystem=strict`, `ProtectHome=read-only`, `PrivateTmp=yes`, `NoNewPrivileges=yes`, `RestrictSUIDSGID=yes`, `ProtectKernelTunables=yes`, `PrivateUsers=yes`, `ProtectControlGroups=yes`;
- `ReadWritePaths` только для каталогов попытки; `InaccessiblePaths` для /etc, /var/lib, /opt, /usr, .ssh, .config/opencode хоста;
- лимиты: CPUQuota 20%, MemoryMax 1G, TasksMax 256, IOWeight 10, TimeoutStopSec 10s, OOMPolicy=kill.

### 5.3 Внешние операции и их контракты

Операции site/CLI/addon/worker, которые может выполнять агент в песочнице, и их границы:

| Операция                  | Разрешено в песочнице                                        | Запрещено (граница)                                         |
| ------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
| Чтение файлов репозитория | Да (свой worktree, read-only для защищённых путей)           | Запись в защищённые пути хоста (/etc, /opt, /usr, /var/lib) |
| Запуск сборки/линтера     | Да (в своём unit, с лимитами CPU/Memory)                     | systemctl без --user, sudo/doas/pkexec, nft/iptables/ufw    |
| Сетевой доступ            | Нет отдельного сетевого периметра (ограничение systemd-user) | Закрытие/открытие портов хоста, изменение системных unit    |
| Доступ к секретам         | Нет (секреты хоста в InaccessiblePaths)                      | Чтение .ssh, .config/opencode хоста                         |
| Запись результатов        | Да (в artDir попытки)                                        | Запись вне каталогов попытки                                |
| Самообновление воркера    | Нет                                                          | /opt/opencode-worker, updater-скрипты (protected-paths)     |

### 5.4 Границы workspace manager и профильных агентов

- **Workspace manager** отвечает за создание/уничтожение worktree и каталогов попытки, но не выдаёт профильным агентам произвольных полномочий. Worktree с общей .git-ссылкой не является границей безопасности.
- **Профильные агенты** (по определению из Agency Agents: frontend, security, performance и т.д.) получают текст инструкции, но не права. Полномочия сервиса ограничены операциями SandboxBackend; произвольный SSH/shell/systemctl через мост не допускается.
- Текст агента ≠ полномочия. Заявка → проверка политики → профильный исполнитель → результат. Операции валидируются до запуска (аналогично protected-paths.mjs в текущем воркере).

### 5.5 Операции resume/cleanup, артефакты, перенос состояния

- resume: при повторе попытки создаётся новый unit с тем же taskId/attemptId; старый останавливается перед запуском.
- cleanup: destroy удаляет worktree (git worktree remove --force) и все каталоги попытки; при отмене attempt worktree архивируется (tar.gz) и коммит сохраняется в `refs/ocw/archive/<unit>`.
- артефакты собираются в artDir перед destroy; после destroy каталог удаляется (артефакты должны быть скопированы наружу до destroy).
- перенос состояния между попытками не предусмотрен — каждая попытка независима (одноразовая dev-среда).

## 6. Архитектура офиса агентов

```
Заявка (задача в dev tracker)
  ↓
Проверка политики (protected-paths, trust-policy по мотивам Paperclip, budget)
  ↓
Профильный исполнитель (определения агентов по мотивам Agency Agents)
  ↓
SandboxBackend (изолированный systemd user unit)
  ↓
Результат (артефакты + журнал) → dev tracker
```

- Полномочия сервиса ограничены операциями SandboxBackend; произвольный SSH/shell/systemctl через мост не допускается.
- Доверенные компоненты: сам воркере, systemd user manager, SandboxBackend.
- Защищённые ресурсы (protected-paths.json текущего воркере): /opt/minecraft-stand, /var/lib/minecraft-stand, /etc/systemd/system, /opt/opencode-worker, /opt/ocw-updater, скрипты установки/обновления воркере.

## 7. Оценка ресурсов и план миграции/отката

### Оценка ресурсов

- **Память**: 1G на песочницу (MemoryMax), реалистично 256–512M в типичной задаче.
- **CPU**: 20% квоты на песочницу, TasksMax 256.
- **Диск**: каждая попытка — собственный worktree + каталоги; очистка при destroy.
- **Сети**: нет отдельного сетевого периметра (текущее ограничение systemd-user).

### План миграции

1. Этап 1 (текущая задача #814): выбор основания, прототип, контракты — сделано.
2. Этап 2 (задача #815): жизненный цикл песочниц (create/prepare/run/collect/destroy) в рабочем воркере, контракт #679.
3. Этап 3 (задача #816): офис профильных агентов, мосты доставки/обновления/стенда.
4. Этап 4 (задачи #817/#818): учёт бесплатных квот и долговечный учёт квотных пулов.

### План отката

- Если усиление systemd-executor окажется недостаточным: пересмотреть выбор, рассмотреть OpenSandbox при наличии root и отдельного хоста.
- Production не менялся; откат — просто не применять изменения в production.
- Прототип во временном каталоге /tmp/ — удаляется без последствий для репозитория.

## 8. Связь с существующими задачами

- Блокирует: #815 (жизненный цикл песочниц, контракт #679), #816 (офис агентов, мосты).
- Связано с: #679 (инстанс исполнителя), #680 (реестр инстансов), #681 (тестовые исполнители), #764 (сетевой мост), #793 (агенты и инструкции для крупных работ — готово).
- Не дублирует: #681 (экспериментальные исполнители, не инфраструктура песочниц), #793 (планирование крупных работ, не брокер привилегий).
- #815 (статус: doing) реализует этап 2 плана миграции (раздел 7.3): SandboxBackend в рабочем воркере opencode-worker — см. раздел 9.

## 9. Внедрение SandboxBackend в рабочий воркере (задача #815)

### 9.1 Интерфейс

Реализовано в `opencode-worker/sandbox-backend.mjs` (クラсс `SandboxBackend`, версия интерфейса `SANDBACKEND_INTERFACE_VERSION = 1`). Бизнес-логика (каталоги, meta, валидация) отделена от runtime — запуск выделен в этап `run`.

```
create({ taskId, attemptId, repoPath, branch }) → meta
prepare({ taskId, attemptId }) → { env, dirs }
run({ taskId, attemptId, inputJson }) → { unit, started }
collect({ taskId, attemptId }) → { meta, state, journal, artifacts, artDir }
destroy({ taskId, attemptId }) → { removed, taskId, attemptId }
selfcheck() → { ok, details[] }
```

- `meta` содержит статус, пути (taskDir, attemptDir, sandboxDir, workspaceDir, artDir, input), время создания, branch, версию интерфейса.
- `inputJson` — произвольный ввод задачи (`{ command, args[] }`), передаётся в sandbox-runner.
- `state` — `systemctl --user show` unit (LoadState, ActiveState, SubState, Result, ExecMainStatus, MemoryMax и т.д.).
- `journal` — хвост журнала unit (`journalctl --user -u <unit>`).
- `artifacts` — проверяемые файлы артефактов попытки (`artifactList`).

### 9.2 Изоляция и защита

Каждая попытка получает свой systemd user unit `ocw-sandbox-<taskId>-<attemptId>.service` со свойствами:

- `ProtectSystem=strict`, `ProtectHome=read-only`, `PrivateTmp=yes`, `NoNewPrivileges=yes`, `RestrictSUIDSGID=yes`, `ProtectKernelTunables=yes`, `PrivateUsers=yes`, `ProtectControlGroups=yes`.
- `ReadWritePaths` только для каталогов попытки (workspace, attempt, sandbox, artifacts).
- `InaccessiblePaths`: `/etc`, `/var/lib`, `/opt`, `/usr`, `agentHome/.ssh`, `agentHome/.config/opencode`, файлы `stateDir` (`queue.db*`, `client.json`, `config.json`).
- Лимиты: `CPUQuota=20%`, `MemoryMax=1G`, `TasksMax=256`, `IOWeight=10`, `TimeoutStopSec=10s`, `OOMPolicy=kill`, `KillMode=control-group`.

Перед запуском команда валидируется `protected-paths.mjs` (`checkCommand`): запрещены `sudo/doas/pkexec`, `systemctl` без `--user`, `nft/iptables`, деструктив в защищённых путях. Секреты хоста, установленный OCW (`/opt/opencode-worker`), управляющие сокеты (`/run/ocw-updater`) и состояние очереди не попадают в unit.

### 9.3 Жизненный цикл Attempt

- `create` — отдельные каталоги Attempt под `stateDir/sandboxes/<taskId>/<attempt>/`.
- `prepare` — отдельный `HOME`/`XDG_CACHE_HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME` внутри `sandboxDir`.
- `run` — запуск unit; при повторном `run` для того же `taskId/attempt` старый unit останавливается перед новым (restart/resume).
- `collect` — состояние, журнал и артефакты attempts перед уборкой.
- `destroy` — остановка unit, удаление worktree (если зарегистрирован), архив отменённой попытки (`archiveAndRemove`: `cancelled-worktree.tar.gz`, `refs/ocw/archive/<unit>`, `commits.bundle`), рекурсивное удаление каталогов Attempt.

### 9.4 Canary (проверка)

Выполнено `selfcheck()` — весь цикл `create → prepare → run → collect → destroy` на тестовой попытке:

- отдельные `HOME`/`XDG_*` Attempt;
- запись в свой `workspaceDir` выполняется;
- запись в контрольный ресурс `/etc/hostname` внутри unit завершается `EACCES` (`ActiveState=failed`, `Result=exit-code`, код 2, статус 2);
- после `destroy` каталоги Attempt удалены.

Проверки пункта 5 (запрещённые действия, независимость соседних попыток, ресурсный лимит `MemoryMax=1G`, уборка без следов) пройдены.

### 9.5 План отката

- Изменения вносятся только в рабочий worktree `feat/ocw-815-3d814571-1` репозитория `opencode-worker`; основной `clone` на `main` и production не затрагиваются.
- `sandbox-backend.mjs` экспортируется, но пока не подключён к циклу `worker.tick()` — никакого воздействия на выполняющиеся попытки.
- Откат — не вливать ветку в `main` и не применять в production; при необходимости удалить worktree.
