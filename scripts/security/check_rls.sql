-- Read-only check: anything the anon key could still reach or change.
-- Run with: psql "$DATABASE_URL" -f scripts/security/check_rls.sql

-- Tables in API-facing schemas with RLS off (expect no rows)
SELECT n.nspname AS schema, c.relname AS table_name
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public', 'canonical', 'archive')
  AND c.relkind IN ('r', 'p')
  AND NOT c.relrowsecurity
ORDER BY 1, 2;

-- Views without security_invoker (expect no rows on Postgres 15+)
SELECT n.nspname AS schema, c.relname AS view_name
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public', 'canonical')
  AND c.relkind = 'v'
  AND NOT coalesce(c.reloptions::text[] @> ARRAY['security_invoker=true'], false)
ORDER BY 1, 2;
