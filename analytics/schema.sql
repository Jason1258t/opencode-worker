-- Private PostgreSQL sink. Run once as the database owner.
-- Give a dedicated non-owner login USAGE on this schema and SELECT, INSERT
-- on the table. Use one stable login per independent producer.
create schema if not exists forge_analytics;
revoke all on schema forge_analytics from public;

create table if not exists forge_analytics.events (
    producer name not null default current_user,
    event_id text not null check (event_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
    payload jsonb not null,
    received_at timestamptz not null default clock_timestamp(),
    primary key (producer, event_id),
    check (jsonb_typeof(payload) = 'object'
        and payload ?& array['id','kind','origin','model','harness','at']
        and payload - array['id','kind','origin','model','harness','at',
                            'requestId','callId','outcome','ttftMs','outputTokens'] = '{}'::jsonb
        and jsonb_strip_nulls(payload) = payload
        and jsonb_typeof(payload->'id') = 'string' and payload->>'id' = event_id
        and payload->>'origin' in ('live','benchmark','probe','demo')
        and jsonb_typeof(payload->'model') = 'string'
        and payload->>'model' ~ '^[a-zA-Z0-9][a-zA-Z0-9_./:+@~-]{0,199}$'
        and jsonb_typeof(payload->'harness') = 'string'
        and payload->>'harness' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
        and payload->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?Z$'),
    check (not payload ? 'requestId' or (jsonb_typeof(payload->'requestId') = 'string'
        and payload->>'requestId' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$')),
    check (not payload ? 'ttftMs' or (jsonb_typeof(payload->'ttftMs') = 'number'
        and (payload->>'ttftMs')::integer >= 0)),
    check (not payload ? 'outputTokens' or (jsonb_typeof(payload->'outputTokens') = 'number'
        and (payload->>'outputTokens')::integer >= 0)),
    check (case payload->>'kind'
        when 'request' then payload ? 'requestId'
            and not payload ?| array['callId','outcome','ttftMs','outputTokens']
        when 'call' then payload ?& array['requestId','callId','outcome']
            and jsonb_typeof(payload->'callId') = 'string'
            and payload->>'callId' ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
            and payload->>'outcome' in ('success','error','unknown')
        when 'quality' then payload ? 'outcome' and payload->>'outcome' in ('passed','failed','unknown')
            and not payload ?| array['callId','ttftMs','outputTokens']
        else false end)
);

create unique index if not exists request_once on forge_analytics.events
    (producer,(payload->>'requestId')) where payload->>'kind' = 'request';
create unique index if not exists call_once on forge_analytics.events
    (producer,(payload->>'callId')) where payload->>'kind' = 'call';

revoke all on forge_analytics.events from public;
alter table forge_analytics.events enable row level security;
alter table forge_analytics.events force row level security;
drop policy if exists own_read on forge_analytics.events;
create policy own_read on forge_analytics.events for select using (producer = current_user);
drop policy if exists own_write on forge_analytics.events;
create policy own_write on forge_analytics.events for insert with check (producer = current_user);
