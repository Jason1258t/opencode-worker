-- Install once as owner in a dedicated database. Neither group is a login.
begin;
create role forge_archive_runtime nologin;
create role forge_archive_reader nologin;
create schema forge_archive;
revoke all on schema forge_archive from public;

-- One monotonic JetStream KV sequence per project, retained across pruning.
create table forge_archive.cursors (
    project text primary key check (project ~ '^[a-z][a-z0-9_-]{0,62}$'),
    revision numeric(20,0) not null check (revision between 1 and 18446744073709551615)
);
create table forge_archive.states (
    project text references forge_archive.cursors(project),
    id text check (id ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$'),
    kind text not null check (kind ~ '^[a-z][a-z0-9_-]{0,62}$'),
    department text not null check (department ~ '^[a-z][a-z0-9_-]{0,62}$'),
    state text not null check (state in ('pending','unknown','done','expired')),
    revision numeric(20,0) not null check (revision between 1 and 18446744073709551615),
    at timestamptz not null,
    submicro smallint not null check (submicro between 0 and 999),
    primary key (project,id),
    unique (project,revision)
);
create index forge_archive_terminal on forge_archive.states(project,at) where state in ('done','expired');

-- Only the service can mutate state. DELETE cannot touch unresolved rows.
alter table forge_archive.states enable row level security;
alter table forge_archive.cursors enable row level security;
create policy read_state on forge_archive.states for select to forge_archive_runtime using (true);
create policy insert_state on forge_archive.states for insert to forge_archive_runtime with check (true);
create policy update_state on forge_archive.states for update to forge_archive_runtime using (true) with check (true);
create policy prune_terminal on forge_archive.states for delete to forge_archive_runtime using (state in ('done','expired'));
create policy manage_cursor on forge_archive.cursors to forge_archive_runtime using (true) with check (true);

-- Intentionally owner-read views. This database contains only operator-visible
-- projections. The panel service must authorize the requested project.
create view forge_archive.recent with (security_barrier=true) as
    select project,id,kind,department,state,revision,at,submicro from forge_archive.states;
create view forge_archive.summary with (security_barrier=true) as
    select project,state,count(*) as total,min(at) as oldest_at,max(at) as newest_at
    from forge_archive.states group by project,state;

revoke all on all tables in schema forge_archive from public;
grant usage on schema forge_archive to forge_archive_reader,forge_archive_runtime;
grant select on forge_archive.recent,forge_archive.summary to forge_archive_reader,forge_archive_runtime;
grant select,insert,update(revision) on forge_archive.cursors to forge_archive_runtime;
grant select,insert,update(state,revision,at,submicro),delete on forge_archive.states to forge_archive_runtime;
commit;
