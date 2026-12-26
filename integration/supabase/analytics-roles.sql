-- One-time owner migration after analytics/schema.sql. NOLOGIN until provisioned.
CREATE ROLE fs_stats NOLOGIN NOINHERIT CONNECTION LIMIT 6;
GRANT USAGE ON SCHEMA forge_analytics TO fs_stats;
GRANT SELECT, INSERT ON forge_analytics.events TO fs_stats;
