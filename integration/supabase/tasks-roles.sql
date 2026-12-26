-- One-time owner migration after taskpg/schema.sql. No passwords or login rights.
-- A name collision must abort the complete migration, never adopt an existing role.
CREATE ROLE fs_panel NOLOGIN NOINHERIT CONNECTION LIMIT 6;
CREATE ROLE fs_home NOLOGIN NOINHERIT CONNECTION LIMIT 6;
GRANT USAGE ON SCHEMA forge_tasks TO fs_panel, fs_home;
GRANT EXECUTE ON FUNCTION forge_tasks.read(text,jsonb),
  forge_tasks.write(text,text,text,jsonb) TO fs_panel, fs_home;
INSERT INTO forge_tasks.bindings(login,project,worker_id)
VALUES ('fs_panel','forge-spirits',NULL), ('fs_home','forge-spirits','home');
-- Deliberate owner view: callers have no direct access to bindings.
CREATE VIEW forge_tasks.preflight_bindings WITH (security_barrier=true) AS
  SELECT project, worker_id FROM forge_tasks.bindings WHERE login=session_user;
REVOKE ALL ON forge_tasks.preflight_bindings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON forge_tasks.preflight_bindings TO fs_panel,fs_home;
SELECT forge_tasks.write('register','bootstrap','forge-spirits-v1',
  '{"project":"forge-spirits","root":"forge-spirits"}'::jsonb);
