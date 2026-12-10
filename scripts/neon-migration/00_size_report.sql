-- 00_size_report.sql
-- Read-only. Run against the CURRENT database (Supabase today, Neon later):
--   psql "$SOURCE_URL" -f scripts/neon-migration/00_size_report.sql
-- Shows what the free-tier storage cap is actually measuring, and the
-- biggest tables, so growth can be tracked month to month.

\echo '== Total database size =='
SELECT pg_size_pretty(pg_database_size(current_database())) AS total_size,
       pg_database_size(current_database())                  AS total_bytes;

\echo '== Size by schema (tables + indexes + toast) =='
SELECT n.nspname                                              AS schema,
       pg_size_pretty(sum(pg_total_relation_size(c.oid)))     AS size,
       sum(pg_total_relation_size(c.oid))                     AS bytes
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'm', 'p')
GROUP BY n.nspname
ORDER BY bytes DESC;

\echo '== 25 largest tables / materialized views =='
SELECT n.nspname || '.' || c.relname                          AS relation,
       c.relkind                                              AS kind,
       pg_size_pretty(pg_total_relation_size(c.oid))          AS total,
       pg_size_pretty(pg_indexes_size(c.oid))                 AS indexes,
       c.reltuples::bigint                                    AS est_rows
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'm', 'p')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY pg_total_relation_size(c.oid) DESC
LIMIT 25;

\echo '== Indexes never used since stats reset (drop candidates, verify first) =='
SELECT s.schemaname || '.' || s.indexrelname                  AS index,
       s.relname                                              AS on_table,
       pg_size_pretty(pg_relation_size(s.indexrelid))         AS size
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0
  AND NOT i.indisprimary
  AND NOT i.indisunique
  AND s.schemaname IN ('public', 'canonical')
ORDER BY pg_relation_size(s.indexrelid) DESC
LIMIT 15;
