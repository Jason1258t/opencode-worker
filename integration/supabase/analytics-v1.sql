-- Run as migration owner on OpenCode Worker Analytics. Synthetic data only.
begin;
set local statement_timeout = '6s';
do $check$
declare
    event jsonb := '{"id":"fs.check.1","requestId":"fs.check.1","origin":"demo","kind":"request","model":"fixture","harness":"fixture","at":"2026-01-01T00:00:00Z"}';
begin
    if has_schema_privilege('anon','forge_analytics','usage') or has_schema_privilege('authenticated','forge_analytics','usage')
       or not (select relrowsecurity from pg_class where oid='forge_analytics.events'::regclass)
    then raise exception 'unexpected access'; end if;
    insert into forge_analytics.events(event_id,payload) values(event->>'id',event);
    insert into forge_analytics.events(event_id,payload) values(event->>'id',event) on conflict do nothing;
    if found then raise exception 'duplicate event'; end if;
    begin
        insert into forge_analytics.events(event_id,payload)
        values('fs.check.2',event || '{"id":"fs.check.2","requestId":"fs.check.2","prompt":"synthetic"}');
        raise exception 'raw prompt accepted';
    exception when check_violation then null; end;
    if (select count(*) from forge_analytics.events where producer=current_user and event_id=event->>'id')<>1
    then raise exception 'missing event'; end if;
end;
$check$;
rollback;
