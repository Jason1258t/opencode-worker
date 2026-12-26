#!/bin/sh
# Real local CLIs. Three disposable databases, no hosted provider.
set -eu
cd "$(dirname "$0")"
umask 077
command -v opencode >/dev/null
case "$(uname -s)" in
  Linux) test -x /usr/bin/bwrap ;;
  Darwin) command -v sandbox-exec >/dev/null ;;
  *) echo 'Strict harness isolation requires Linux or macOS' >&2; exit 1 ;;
esac
profile=$(mktemp -d /tmp/forgeproject.XXXXXXXX)
broker=
cleanup(){
  if [ -n "$broker" ]; then kill "$broker" 2>/dev/null || true; wait "$broker" || true; fi
  if [ -f "$profile/db/postmaster.pid" ]; then pg_ctl -D "$profile/db" -m fast -w stop || return; fi
  rm -rf "$profile"
}
trap cleanup EXIT
unset PGHOST PGPORT PGUSER PGDATABASE PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD PGHOSTADDR PGSSLMODE
server=${FS_TEST_NATS_SERVER:-$(command -v nats-server || true)}
test -x "$server" || { echo 'Set FS_TEST_NATS_SERVER to the nats-server binary' >&2; exit 1; }
FS_NATS_TOKEN=$(openssl rand -hex 32)
printf 'authorization { token: "%s" }\n' "$FS_NATS_TOKEN" > "$profile/nats.conf"
"$server" -a 127.0.0.1 -p -1 -js -c "$profile/nats.conf" -sd "$profile/js" -ports_file_dir "$profile" >"$profile/nats.log" 2>&1 &
broker=$!
FS_NATS_URL=$(python3 - "$profile/$(basename "$server")_$broker.ports" <<'END'
import json,sys,time
for _ in range(100):
    try:
        with open(sys.argv[1]) as f: url=json.load(f)['nats'][0]
        assert url.startswith('nats://127.0.0.1:')
        print(url)
        break
    except (OSError,ValueError):
        time.sleep(0.05)
else: sys.exit('NATS did not start')
END
)
export FS_NATS_URL FS_NATS_TOKEN
initdb -U admin -D "$profile/db" --auth-local=trust --auth-host=reject --no-locale --no-sync -E UTF8 > "$profile/init"
pg_ctl -D "$profile/db" -l "$profile/log" -o "-F -c listen_addresses='' -k $profile" -w start
sql(){ psql -X -q -v ON_ERROR_STOP=1 -U admin -h "$profile" "$@"; }
sql postgres -c 'create role anon nologin; create role authenticated nologin'
sql postgres -c 'create database tasks'
sql postgres -c 'create database stats'
sql postgres -c 'create database office'
sql office -f ../worker/office/postgres.sql
sql office <<'SQL'
create role fs_office login;
grant forge_office_runtime to fs_office;
create role fs_office_panel login;
grant forge_office_reader to fs_office_panel;
SQL
export FS_OFFICE_PANEL_DB="host=$profile user=fs_office_panel dbname=office sslmode=disable"
sql tasks -f ../taskpg/schema.sql
sql stats -f ../analytics/schema.sql
sql tasks -f supabase/tasks-v1.sql
sql tasks <<'SQL'
create role fs_panel login;
create role fs_worker login;
grant usage on schema forge_tasks to fs_panel,fs_worker;
grant execute on function forge_tasks.read(text,jsonb), forge_tasks.write(text,text,text,jsonb) to fs_panel,fs_worker;
insert into forge_tasks.bindings values ('fs_panel','site',null),('fs_worker','site','home');
SQL
sql stats <<'SQL'
create role fs_stats login;
grant usage on schema forge_analytics to fs_stats;
grant select,insert on forge_analytics.events to fs_stats;
SQL
export FS_PANEL_DB="host=$profile user=fs_panel dbname=tasks sslmode=disable"
export FS_WORKER_DB="host=$profile user=fs_worker dbname=tasks sslmode=disable"
export FS_ANALYTICS_DSN="host=$profile user=fs_stats dbname=stats sslmode=disable"
(cd ../frontend && npm run build)
(cd ../worker && go build -o "$profile/forge" ./cmd/forge-spirits && go build -o "$profile/harness" ./cmd/forge-harness && go build -o "$profile/library" ./cmd/forge-connections)
(cd ../analytics && go build -o "$profile/stats" ./cmd/forge-analytics)
(cd ../dispatch && go build -o "$profile/dispatch" ./cmd/forge-dispatch)
go build -o "$profile/stand" .
./pki.sh "$profile"
git init -q --template= "$profile/project"
echo base >"$profile/project/README"
git -C "$profile/project" add README
git -C "$profile/project" -c user.email=fixture@invalid -c user.name=Fixture -c commit.gpgsign=false commit -qm fixture
git init -q --bare --template= "$profile/bare.git"
git -C "$profile/project" -c core.hooksPath=/dev/null push -q "$profile/bare.git" HEAD:refs/heads/integration
mkdir "$profile/stage"
export FS_OPENCODE="$(command -v opencode)"
node project.cjs "$profile"
test ! -e "$profile/office/office.db"
approved=$(sql office -Atc "select count(*) from forge_office.orders where body->>'state'='approved'")
if [ "${FS_TEST_CHAIN:-0}" = 1 ]; then test "$approved" = 4; else test "$approved" = 2; fi
echo 'PASS PostgreSQL Office runtime and separate dashboard reader, no SQLite fallback'
