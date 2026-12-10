-- 03_post_restore.sql
-- Run on Neon after pg_restore (02_copy.sh does this).

-- Materialized views are restored WITH NO DATA when their source tables were
-- restored after them; refresh every one so the website has cards to show.
DO $$
DECLARE mv record;
BEGIN
  FOR mv IN
    SELECT schemaname, matviewname
    FROM pg_matviews
    WHERE schemaname IN ('public', 'canonical')
    ORDER BY schemaname, matviewname
  LOOP
    RAISE NOTICE 'Refreshing %.%', mv.schemaname, mv.matviewname;
    EXECUTE format('REFRESH MATERIALIZED VIEW %I.%I', mv.schemaname, mv.matviewname);
  END LOOP;
END
$$;

-- Fresh planner statistics, otherwise first queries can pick bad plans.
ANALYZE;

SELECT pg_size_pretty(pg_database_size(current_database())) AS neon_size_after_restore;
