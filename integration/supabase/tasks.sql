-- Только OpenCode Worker Tasks. Отправлять целиком одним вызовом execute_sql.
-- Проверяем поведение прежних RPC через SQL. Приложение и его роль здесь не участвуют.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '5s';
set local search_path = pg_catalog, public;

do $audit$
declare
    tid constant text := 'fs-v1-audit-task';
    idem constant text := 'fs-v1-audit-enqueue';
    ms constant bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
    item public.ts_tasks;
    replay public.ts_idempotency;
begin
    if exists (select 1 from public.ts_idempotency where key = idem)
        or exists (select 1 from public.ts_tasks where id = tid) then
        raise exception 'Reserved audit ID already in use';
    end if;

    select * into strict item from public.ts_create_task(
        tid, 'Synthetic fixture', '', 'feature', null, 1, 'fs-v1-audit', null,
        'open', 1, 'audit', '[]', '["check"]', '[]', '[]', ms, ms, null, true);
    select * into strict item from public.ts_update_task(tid, '{"state":"queued"}', 1, ms);
    if item.rev is distinct from 2 or item.state is distinct from 'queued' then
        raise exception 'Unexpected queue state';
    end if;
    perform 1 from public.ts_update_task(tid, '{"title":"stale"}', 1, ms);
    if found then raise exception 'Stale revision accepted'; end if;

    select * into strict item from public.ts_claim(
        tid, 'grant-a', 'worker-a', 60, ms + 60000, 'claimed', 'worker-a', ms, ms, 2);
    perform 1 from public.ts_claim(
        tid, 'grant-b', 'worker-b', 60, ms + 60000, 'claimed', 'worker-b', ms, ms, 2);
    if found or item.claim_id is distinct from 'grant-a' or item.rev is distinct from 3 then
        raise exception 'Single grant check failed';
    end if;

    -- Два наблюдения о старой схеме. При исправлении нужно обновить ожидания.
    -- RPC завершения принимает ревизию, без идентификатора допуска и без проверки срока.
    select * into strict item from public.ts_clear_claim_fields(
        tid, 'done', ms + 61000, 3, ms + 61000, 'synthetic');
    if item.rev is distinct from 4 or item.state is distinct from 'done' then
        raise exception 'Recheck legacy completion semantics';
    end if;
    perform 1 from public.ts_idempotency_put(idem, 'enqueue', tid, 'one', ms, ms + 60000);
    perform 1 from public.ts_idempotency_put(idem, 'different', tid, 'two', ms, ms + 60000);
    select * into strict replay from public.ts_idempotency_get(idem);
    if replay.result is distinct from 'two' or replay.operation is distinct from 'different' then
        raise exception 'Recheck legacy key reuse semantics';
    end if;
end;
$audit$;

select t.state, t.rev, k.operation as last_operation_under_same_key
from public.ts_tasks t join public.ts_idempotency k on k.task_id = t.id
where t.id = 'fs-v1-audit-task' and k.key = 'fs-v1-audit-enqueue';
rollback;
