-- Только OpenCode Worker Analytics. Выполнять целиком одним вызовом execute_sql.
-- Все примеры синтетические. Явные отрицательные id исключают вызовы nextval.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '5s';

do $audit$
declare
    p constant text := 'fs-v1-audit';
    r constant text := 'fs-v1-audit-logical';
    run constant text := 'fs-v1-audit-quality';
begin
    if exists (select 1 from analytics.an_raw_events where project = p or producer_id = p)
        or exists (select 1 from analytics.an_benchmark_results where project = p or run_id = run) then
        raise exception 'Reserved audit IDs already in use';
    end if;

    insert into analytics.an_raw_events
        (id, producer_id, event_id, occurred_at, event_type, project, origin,
         logical_request_id, physical_call_id, retry_index, outcome)
    values
        (-801, p, 'a', now(), 'end', p, 'benchmark', r, 'fs-audit-call-a', 0, 'error'),
        (-802, p, 'b', now(), 'end', p, 'benchmark', r, 'fs-audit-call-b', 1, 'success');
    insert into analytics.an_raw_events
        (id, producer_id, event_id, occurred_at, event_type, project, origin,
         logical_request_id, physical_call_id, retry_index, outcome)
    values (-803, p, 'b', now(), 'end', p, 'benchmark', r, 'fs-audit-call-b', 1, 'success')
    on conflict (producer_id, event_id) do nothing;
    if found then raise exception 'Duplicate event inserted'; end if;

    begin
        insert into analytics.an_raw_events
            (id, producer_id, event_id, occurred_at, event_type, project, origin)
        values (-804, p, 'c', now(), 'end', p, 'invalid');
        raise exception 'Invalid origin accepted';
    exception when check_violation then
        null;
    end;

    insert into analytics.an_requests (id, logical_request_id, project, model, endpoint)
    values (-801, r, p, 'fixture', 'offline');
    if not exists (select 1 from analytics.an_requests where logical_request_id = r
                   and tokens_in is null and tokens_out is null) then
        raise exception 'Unknown usage must stay null';
    end if;

    insert into analytics.an_benchmark_runs (id, run_id, project, manifest, status)
    values (-801, run, p, '{"synthetic":true}', 'completed');
    -- Повторная вставка той же оценки допустима в старой схеме. При добавлении
    -- дедупликации обновить проверку и включить ID повторения для разных прогонов.
    insert into analytics.an_benchmark_results (id, run_id, project, case_id, verdict, evidence)
    values (-801, run, p, 'case-a', 'inconclusive', '{"synthetic":true}'),
           (-802, run, p, 'case-a', 'inconclusive', '{"synthetic":true}');
    if (select count(*) from analytics.an_benchmark_results where run_id = run) <> 2 then
        raise exception 'Recheck legacy result deduplication semantics';
    end if;
end;
$audit$;

select count(*) as events, count(distinct logical_request_id) as logical_requests,
       count(distinct physical_call_id) as physical_calls,
       count(*) filter (where origin = 'live') as live_events,
       (select count(*) from analytics.an_benchmark_results
        where run_id = 'fs-v1-audit-quality') as rows_for_one_case
from analytics.an_raw_events where project = 'fs-v1-audit';
rollback;
