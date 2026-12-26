package main

import (
	"context"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

func databaseTarget(dsn, ref, role string, e endpoints) (*pgx.ConnConfig, string) {
	if !rolePattern.MatchString(role) || strings.HasPrefix(role, "pg_") || strings.HasPrefix(role, "supabase_") {
		return nil, "expectation_invalid"
	}
	switch role {
	case "postgres", "admin", "anon", "authenticated", "service_role", "authenticator":
		return nil, "privileged_role"
	}
	if dsn == "" {
		return nil, "credential_missing"
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, "dsn_invalid"
	}
	if cfg.User != role || cfg.Database != "postgres" || cfg.Port != 5432 || len(cfg.Fallbacks) != 0 {
		return nil, "destination_mismatch"
	}
	for param := range cfg.RuntimeParams {
		if param != "application_name" {
			return nil, "dsn_invalid"
		}
	}
	if e.socket != "" {
		if !filepath.IsAbs(e.socket) || cfg.Host != e.socket {
			return nil, "destination_mismatch"
		}
	} else {
		if cfg.Host != "db."+ref+".supabase.co" {
			return nil, "destination_mismatch"
		}
		if cfg.TLSConfig == nil || cfg.TLSConfig.InsecureSkipVerify || cfg.TLSConfig.ServerName != cfg.Host {
			return nil, "tls_required"
		}
	}
	cfg.RuntimeParams = map[string]string{"default_transaction_read_only": "on", "search_path": "pg_catalog", "application_name": "forge-preflight"}
	cfg.DefaultQueryExecMode = pgx.QueryExecModeExec
	return cfg, "ok"
}

func (c config) database(ctx context.Context, e endpoints, dsn, role, kind string) string {
	ref, schema := c.tasksRef, "forge_tasks"
	if kind == "analytics" {
		ref, schema = c.analyticsRef, "forge_analytics"
		if !refPattern.MatchString(ref) || ref == c.tasksRef {
			return "expectation_invalid"
		}
	} else if !c.validTasks() {
		return "expectation_invalid"
	}
	cfg, status := databaseTarget(dsn, ref, role, e)
	if status != "ok" {
		return status
	}
	cfg.ConnectTimeout = c.timeout
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return "connection_failed"
	}
	defer func() {
		end, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		conn.Close(end)
	}()
	tx, err := conn.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return "transaction_failed"
	}
	defer tx.Rollback(ctx)
	var identity, safe, private bool
	err = tx.QueryRow(ctx, roleQuery, role, schema).Scan(&identity, &safe, &private)
	if err != nil {
		return "schema_unconfirmed"
	}
	if !identity {
		return "identity_mismatch"
	}
	if !safe {
		return "privileged_role"
	}
	if !private {
		return "schema_exposed"
	}
	if kind == "analytics" {
		return analytics(ctx, tx)
	}
	return c.tasks(ctx, tx, kind)
}

// Reject indirect ownership as well as an explicit privileged login.
// No names, errors, project data or SQL returned by the peer leave this process.
const roleQuery = `
 SELECT current_user::text=$1 AND session_user=current_user AND current_database()='postgres'
        AND current_setting('transaction_read_only')='on',
   NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
        OR EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid)
        OR r.oid=n.nspowner OR has_schema_privilege(n.oid,'CREATE')
        OR EXISTS(SELECT FROM pg_database WHERE datname=current_database() AND datdba=r.oid)
        OR EXISTS(SELECT FROM pg_class WHERE relnamespace=n.oid AND relowner=r.oid)
        OR EXISTS(SELECT FROM pg_proc WHERE pronamespace=n.oid AND proowner=r.oid)),
   has_schema_privilege(n.oid,'USAGE')
    AND NOT EXISTS(SELECT FROM pg_roles x WHERE x.rolname IN ('anon','authenticated')
         AND has_schema_privilege(x.oid,n.oid,'USAGE'))
    AND NOT EXISTS(SELECT FROM aclexplode(n.nspacl) WHERE grantee=0)
 FROM pg_roles r CROSS JOIN pg_namespace n WHERE r.rolname=current_user AND n.nspname=$2`

const taskQuery = `
 SELECT count(*)=6 AND bool_and(relrowsecurity AND NOT relforcerowsecurity
     AND NOT EXISTS(SELECT FROM pg_policy WHERE polrelid=pg_class.oid)),
   bool_and(NOT has_table_privilege(oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(oid,'SELECT,INSERT,UPDATE,REFERENCES')),
   (SELECT count(*)=2 AND bool_and(prosecdef AND has_function_privilege(oid,'EXECUTE')
    AND coalesce('search_path=pg_catalog, forge_tasks, pg_temp'=ANY(proconfig),false)
    AND NOT EXISTS(SELECT FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) WHERE grantee=0))
    FROM pg_proc WHERE oid IN ('forge_tasks.read(text,jsonb)'::regprocedure,
                              'forge_tasks.write(text,text,text,jsonb)'::regprocedure))
    AND NOT EXISTS(SELECT FROM pg_proc WHERE pronamespace='forge_tasks'::regnamespace
      AND oid NOT IN ('forge_tasks.read(text,jsonb)'::regprocedure,
                      'forge_tasks.write(text,text,text,jsonb)'::regprocedure)
      AND has_function_privilege(oid,'EXECUTE'))
 FROM pg_class WHERE relnamespace='forge_tasks'::regnamespace AND relkind='r'
 AND relname IN ('dataset','bindings','projects','changes','intents','attempts')`

func (c config) tasks(ctx context.Context, tx pgx.Tx, kind string) string {
	var rls, closed, functions bool
	if err := tx.QueryRow(ctx, taskQuery).Scan(&rls, &closed, &functions); err != nil {
		return "schema_unconfirmed"
	}
	if !rls {
		return "rls_invalid"
	}
	if !closed || !functions {
		return "grants_invalid"
	}
	var authority string
	if err := tx.QueryRow(ctx, `SELECT forge_tasks.read('authority','{}') #>> '{}'`).Scan(&authority); err != nil || authority != c.authority {
		return "authority_mismatch"
	}
	var project bool
	if err := tx.QueryRow(ctx, `SELECT forge_tasks.read('projects','{}')=jsonb_build_array(
  jsonb_build_object('ProjectID',$1::text,'Name',$1::text))`, c.project).Scan(&project); err != nil || !project {
		return "project_mismatch"
	}
	// The standard read API intentionally omits worker_id. An owner-provided
	// self-only projection can attest to the exact binding without DML.
	var binding bool
	worker := ""
	if kind == "worker" {
		worker = c.worker
	}
	err := tx.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(project=$1 AND worker_id IS NOT DISTINCT FROM nullif($2::text,''))
 FROM forge_tasks.preflight_bindings`, c.project, worker).Scan(&binding)
	if err != nil {
		return "binding_unconfirmed"
	}
	if !binding {
		return "binding_mismatch"
	}
	return "ok"
}

const analyticsQuery = `
 SELECT c.relrowsecurity AND c.relforcerowsecurity AND row_security_active(c.oid),
   has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT')
    AND NOT has_table_privilege(c.oid,'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT has_any_column_privilege(c.oid,'UPDATE,REFERENCES'),
   (SELECT count(*)=2 AND bool_and(polpermissive AND polroles=ARRAY[0::oid] AND
      CASE polcmd
      WHEN 'r' THEN polname='own_read' AND polqual IS NOT NULL AND pg_get_expr(polqual,polrelid)='(producer = CURRENT_USER)'
      WHEN 'a' THEN polname='own_write' AND polwithcheck IS NOT NULL AND pg_get_expr(polwithcheck,polrelid)='(producer = CURRENT_USER)'
      ELSE false END)
    FROM pg_policy WHERE polrelid=c.oid)
 FROM pg_class c WHERE c.oid='forge_analytics.events'::regclass AND c.relkind='r'`

func analytics(ctx context.Context, tx pgx.Tx) string {
	var rls, grants, policies bool
	if err := tx.QueryRow(ctx, analyticsQuery).Scan(&rls, &grants, &policies); err != nil {
		return "schema_unconfirmed"
	}
	if !rls || !policies {
		return "rls_invalid"
	}
	if !grants {
		return "grants_invalid"
	}
	var visible bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM forge_analytics.events WHERE producer=current_user LIMIT 1)`).Scan(&visible); err != nil {
		return "read_failed"
	}
	return "ok"
}
