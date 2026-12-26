-- Install once as owner in a dedicated Office database. Application logins
-- inherit ONE of the following roles. Neither role can create schema objects.
begin;
create role forge_office_runtime nologin;
create role forge_office_reader nologin;
create schema forge_office;
revoke all on schema forge_office from public;
set local search_path = pg_catalog, forge_office;
create table forge_office.metadata (
 version integer primary key check (version = 1),
 authority uuid not null default gen_random_uuid()
);
insert into forge_office.metadata(version) values(1);

-- Preserve the exact bytes hashed by dispatch receipts (json, not jsonb).
create table forge_office.orders (
 project text not null, id text collate "C" not null, sender text not null, recipient text not null,
 priority integer not null, body json not null, rowid bigint generated always as identity,
 primary key(project,id), check(body->>'project'=project and body->>'id'=id)
);
create index on forge_office.orders(project,rowid desc);
create index on forge_office.orders(project,recipient,priority desc,rowid);
create index on forge_office.orders(project,priority desc,rowid) where body->>'state'='issued';
create unique index exclusive_resource on forge_office.orders(project,(body->>'kind'),(body->>'subject'))
 where body->>'kind' in ('cleanup','capability') and body->>'state' in ('running','unknown');
create table forge_office.deliveries(
 project text, subject text, destination text, id text not null, primary key(project,subject,destination)
);
create table forge_office.intents(
 project text, actor text, key text, fingerprint bytea not null check(length(fingerprint)=32), primary key(project,actor,key)
);
create table forge_office.notes(
 project text, id text, author text not null, department text not null, role text not null, scope text not null,
 text text not null, evidence text not null, exception boolean not null, archived text not null default '',
 created text not null, rowid bigint generated always as identity, primary key(project,id)
);
create index on forge_office.notes(project, archived, scope, department, author);
create unique index current_instruction on forge_office.notes(project,evidence) where scope='instruction' and archived='';
create table forge_office.cache_objects(
 project text, cache text, name text, size integer not null, identity text not null,
 rowid bigint generated always as identity, primary key(project,cache,name)
);
create table forge_office.office_dispatch_receipts(
 operation text primary key check(length(operation)=64),
 project text not null, order_id text not null, payload bytea not null check(length(payload) between 1 and 32768),
 checksum bytea not null check(length(checksum)=32), rowid bigint generated always as identity,
 unique(project,order_id), foreign key(project,order_id) references forge_office.orders
);
create view forge_office.dashboard with (security_barrier=true) as
 select project,rowid,json_build_object('project',project,'id',id,'kind',body->>'kind',
 'target',recipient,'state',body->>'state','deadline',body->>'deadline') as body from forge_office.orders;

grant usage on schema forge_office to forge_office_runtime,forge_office_reader;
grant select on forge_office.metadata to forge_office_runtime,forge_office_reader;
grant select on forge_office.dashboard to forge_office_reader;
grant select,insert on forge_office.orders,forge_office.deliveries,forge_office.intents,
 forge_office.notes,forge_office.cache_objects,forge_office.office_dispatch_receipts to forge_office_runtime;
grant update(body) on forge_office.orders to forge_office_runtime;
grant update(archived) on forge_office.notes to forge_office_runtime;
grant delete on forge_office.cache_objects to forge_office_runtime;
commit;
