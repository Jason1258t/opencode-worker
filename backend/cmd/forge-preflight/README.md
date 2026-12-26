# forge-preflight

Команда проверяет существующие подключения для одного проекта Forge и одного Worker. Она выполняет запросы PostgreSQL в транзакциях `REPEATABLE READ READ ONLY` с откатом и два HTTPS GET. Она не мигрирует базы, не создаёт задачи, не отправляет события и не загружает файлы в Storage. Запускайте её на доверенном узле, которому разрешён доступ ко всем четырём секретам.

## Что подготовить

Сверьте назначение сервисов с владельцем. Возьмите ожидаемые Supabase project ref, UUID набора Tasks, логины и SHA-256 уже сохранённого объекта из независимого доверенного источника. Значение `authority` владелец сверяет через `SELECT authority FROM forge_tasks.dataset`. Проект Forge должен быть зарегистрирован заранее. Для Tasks и Analytics требуются разные проекты Supabase. Storage может использовать тот же проект, что и Tasks.

Передайте параметры подключения через менеджер секретов в окружение процесса. Шаблоны ниже показывают формат значений. Замените обозначения в угловых скобках. Компоненты URI, включая пароль, требуют процентного кодирования.

```text
FS_PANEL_DB=postgresql://fs_panel:<password>@db.<tasks-ref>.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/secure/tasks-ca.pem
FS_WORKER_DB=postgresql://fs_home:<password>@db.<tasks-ref>.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/secure/tasks-ca.pem
FS_ANALYTICS_DSN=postgresql://fs_stats:<password>@db.<analytics-ref>.supabase.co:5432/postgres?sslmode=verify-full&sslrootcert=/secure/analytics-ca.pem
FS_STORAGE_ENDPOINT=https://<storage-ref>.supabase.co
FS_STORAGE_BUCKET=reports
FS_STORAGE_KEY=<server-secret>
```

Используйте доверенный CA и чистое окружение без унаследованных параметров PG*. Допускается только прямой адрес проекта, порт 5432, база postgres и проверка сертификата с именем сервера. Пулы, резервные адреса и переопределение роли через options не поддерживаются. Для Storage допустим суффикс `/storage/v1`. Ключ серверный, формата `sb_secret_…` или JWT `service_role` с совпадающим ref. Такие ключи дают широкие права и могут обходить RLS. Храните их отдельно от клиентских настроек. Успех подтверждает доступ с этим ключом и признак приватности bucket. Права обычных пользователей и политики Storage он не проверяет.

## Права PostgreSQL

Владелец отдельно подготавливает три выделенных LOGIN без членства в других ролях, владения объектами, CREATE в проверяемой схеме, SUPERUSER, BYPASSRLS, CREATEROLE, CREATEDB и REPLICATION. Не передавайте CLI логин владельца. Схемы закрыты для PUBLIC, anon и authenticated.

Для Tasks используйте [миграцию и порядок выдачи прав](../../../taskpg/README.md). Пример для новых логинов, который владелец выполняет однократно в целевой базе Tasks после отдельного согласования. Перед повтором сверьте существующие привязки и определение представления.

```sql
BEGIN;
GRANT USAGE ON SCHEMA forge_tasks TO fs_panel, fs_home;
GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),
  forge_tasks.write(text,text,text,jsonb) TO fs_panel, fs_home;
INSERT INTO forge_tasks.bindings(login,project,worker_id)
  VALUES ('fs_panel','site',NULL), ('fs_home','site','home');

CREATE VIEW forge_tasks.preflight_bindings WITH (security_barrier=true) AS
  SELECT project, worker_id FROM forge_tasks.bindings WHERE login=session_user;
REVOKE ALL ON forge_tasks.preflight_bindings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON forge_tasks.preflight_bindings TO fs_panel, fs_home;
COMMIT;
```

Представление создаёт владелец таблицы. Оно нужно только диагностике и отсутствует в штатной миграции. Роль видит только собственные привязки. Без него `forge_tasks.read` подтверждает каталог проектов, но скрывает worker_id. В этом случае результат `binding_unconfirmed` и код выхода 1. Не выдавайте SELECT на саму таблицу. Ожидается ровно одна привязка на логин, NULL для панели и точный ID для Worker. На шести таблицах Tasks требуется RLS без FORCE и без разрешающих политик. Функции read/write работают с SECURITY DEFINER и фиксированным search_path.

В отдельной базе Analytics после [миграции](../../../analytics/schema.sql) выдайте права производителю событий.

```sql
GRANT USAGE ON SCHEMA forge_analytics TO fs_stats;
GRANT SELECT, INSERT ON forge_analytics.events TO fs_stats;
```

Команда проверяет FORCE RLS и обе политики для current_user по форме из миграции. Пустая таблица допустима. Права записи проверяются по каталогу PostgreSQL. Успех не доказывает выполнение записи.

## Запуск из backend

Подставьте проверенные значения в переменные примера. Каждая проверка получает отдельный таймаут от 100ms до 1m. Для Storage один таймаут покрывает оба GET. Переходы по редиректам отключены. Объект `reports/site/report-1` читается потоком до лимита 8 МиБ, содержимое не сохраняется.

```sh
go build -mod=readonly -o ./forge-preflight ./cmd/forge-preflight
./forge-preflight -tasks-ref "$TASKS_REF" -analytics-ref "$ANALYTICS_REF" \
  -storage-ref "$STORAGE_REF" -authority "$AUTHORITY_ID" \
  -project site -worker home -panel-role fs_panel -worker-role fs_home \
  -analytics-role fs_stats -bucket reports -artifact report-1 \
  -sha256 "$EXPECTED_SHA256" -timeout 8s
```

JSON содержит `ok` и упорядоченный список `results` с полями `check`, `status`, `elapsedMs` для tasks.panel, tasks.worker, analytics и storage. Код 0 означает успех всех четырёх проверок, 1 означает хотя бы один отказ или неподтверждённый результат, 2 означает ошибку разбора аргументов. При destination_mismatch, privileged_role, rls_invalid или sha256_mismatch остановите подключение и сверьте настройки с владельцем. Таймаут допускает повтор этого чтения.

## Автономная проверка

Запускайте под обычным пользователем с локальными initdb и pg_ctl. Убедитесь, что TestCluster прошёл без SKIP. Тест использует временный кластер с Unix-сокетом и локальный HTTPS-сервер. Секреты и доступ к облаку не нужны.

```sh
FS_TEST_INITDB=1 go test -race -count=1 -v ./cmd/forge-preflight
go vet ./cmd/forge-preflight
```
