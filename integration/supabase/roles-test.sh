#!/bin/sh
# Exercise the exact hosted grants using an isolated cluster. Never open a TCP port.
set -eu
cd "$(dirname "$0")"
umask 077
unset PGHOST PGPORT PGUSER PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD PGHOSTADDR PGSSLMODE
tmp=$(mktemp -d /tmp/forge-roles.XXXXXXXX)
cleanup(){
 if test -f "$tmp/db/postmaster.pid"; then pg_ctl -D "$tmp/db" -m fast -w stop || return; fi
 rm -rf "$tmp"
}
trap cleanup EXIT
initdb -U admin -D "$tmp/db" --auth-local=trust --auth-host=reject --no-locale --no-sync -E UTF8 > "$tmp/init"
pg_ctl -D "$tmp/db" -l "$tmp/log" -o "-F -c listen_addresses='' -k $tmp" -w start
sql(){ user=$1; database=$2; shift 2; psql -X -qAt -v ON_ERROR_STOP=1 -h "$tmp" -U "$user" -d "$database" "$@"; }
sql admin postgres -c 'create role anon nologin; create role authenticated nologin'
sql admin postgres -c 'create database tasks'
sql admin postgres -c 'create database stats'
sql admin tasks -f ../../taskpg/schema.sql
sql admin stats -f ../../analytics/schema.sql
sql admin tasks -1 -f tasks-roles.sql
sql admin stats -1 -f analytics-roles.sql
test "$(sql admin postgres -c "select count(*) from pg_roles where rolname in ('fs_panel','fs_home','fs_stats') and not rolcanlogin")" = 3
sql admin postgres -c 'alter role fs_panel login; alter role fs_home login; alter role fs_stats login'
test "$(sql fs_panel tasks -c "select project from forge_tasks.preflight_bindings where worker_id is null")" = forge-spirits
test "$(sql fs_home tasks -c "select project from forge_tasks.preflight_bindings where worker_id='home'")" = forge-spirits
test "$(sql fs_home tasks -c "select forge_tasks.read('projects','{}')->0->>'ProjectID'")" = forge-spirits
if sql fs_home tasks -c "select * from forge_tasks.bindings" 2>/dev/null; then exit 1; fi
if sql fs_stats tasks -c "select forge_tasks.read('projects','{}')" 2>/dev/null; then exit 1; fi
if sql fs_home stats -c "select * from forge_analytics.events" 2>/dev/null; then exit 1; fi
sql fs_stats stats -f analytics-v1.sql
echo 'PASS isolated role migrations, view, login boundaries and analytics'
