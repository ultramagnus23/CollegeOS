-- Migration 161: close the tables and views that the public (anon) key can reach
-- ============================================================================
-- WHY
--   Supabase's security advisor (checked live 2026-12-10) flags:
--     * public.chancing_history, 34 tables in the canonical schema and
--       archive.masters_pathways with row-level security (RLS) switched off.
--       22 of the canonical tables also grant INSERT/UPDATE/DELETE to anon,
--       so anyone holding the website's public anon key could rewrite or
--       wipe catalog data through the REST API.
--     * 7 views that run with their owner's rights instead of the caller's
--       ("security definer views"), which lets anon read through RLS on the
--       tables beneath them.
--
-- WHO KEEPS ACCESS (verified 2026-12-10)
--   * Backend on Render: DATABASE_URL as role postgres, which has BYPASSRLS.
--   * Scrapers / GitHub Actions: SUPABASE_DB_URL (postgres) or the
--     service-role key (service_role has BYPASSRLS).
--   Neither is affected by anything below. Same pattern as migration 153.
--
--   * Website (src/lib/collegeService.ts with VITE_CATALOG_SOURCE unset)
--     reads canonical catalog tables with the anon key, and the
--     canonical.search_colleges / search_institutions RPCs are SECURITY
--     INVOKER, so they read institution_search_index, institution_aliases
--     and institution_programs as anon too. Those tables get a read-only
--     policy (section 2). Everything else becomes deny-by-default.
--
-- ALSO FIXES
--   canonical.institution_deadlines and canonical.institution_requirements
--   already had RLS on with no policy, so the college detail page's
--   deadlines and requirements sections came back empty for anon. They get
--   the same read-only policy.
--
-- PORTABILITY (Supabase and Neon)
--   * Policies use TO PUBLIC, so they don't depend on Supabase's role names.
--   * Grants are only revoked from roles that exist.
--   * Tables or views that don't exist (e.g. archive schema not copied to
--     Neon) are skipped.
--   * security_invoker needs Postgres 15+; older servers skip that step
--     with a notice.
--   * Every step is idempotent, so a re-run is harmless.
--
-- NOT CHANGED
--   * Materialized views (canonical.mv_college_cards etc.) can't carry RLS;
--     the website needs them readable.
--   * Tables that already had RLS and policies.
--   * Default privileges for future tables (a new canonical table will
--     still be granted to anon; enable RLS on it in its own migration).
--
-- ROLLBACK: see the block at the bottom.
-- ============================================================================

-- 1. Turn RLS on (deny-by-default for every role without BYPASSRLS) -------------
DO $$
DECLARE
  t text;
  tables text[] := ARRAY[
    -- user data
    'public.chancing_history',
    -- catalog data read by the website / search RPCs (policy added in step 2)
    'canonical.institution_admissions',
    'canonical.institution_aliases',
    'canonical.institution_campus_life',
    'canonical.institution_completeness',
    'canonical.institution_demographics',
    'canonical.institution_financials',
    'canonical.institution_outcomes',
    'canonical.institution_programs',
    'canonical.institution_quality_scores',
    'canonical.institution_rankings',
    'canonical.institution_search_index',
    -- backend / scraper-only tables (no policy: closed to anon)
    'canonical.data_quality_snapshots',
    'canonical.eu_admissions_profile',
    'canonical.india_admissions_profile',
    'canonical.india_financial_aid',
    'canonical.institution_admissions_merge_archive',
    'canonical.institution_completeness_merge_archive',
    'canonical.institution_embeddings',
    'canonical.institution_financials_merge_archive',
    'canonical.institution_merge_history',
    'canonical.institution_placements',
    'canonical.institution_rankings_merge_archive',
    'canonical.masters_admission_datapoints',
    'canonical.masters_program_deadlines',
    'canonical.masters_program_pathways',
    'canonical.masters_programs',
    'canonical.masters_scrape_log',
    'canonical.scraper_execution_history',
    'canonical.stg_institution_candidates',
    'canonical.stg_institution_matches',
    'canonical.uk_admissions_profile',
    'canonical.uk_financial_support',
    'canonical.us_admissions_profile',
    'canonical.us_financial_aid',
    'archive.masters_pathways'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass(t) IS NULL THEN
      RAISE NOTICE '161: % not found, skipped', t;
    ELSE
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
END
$$;

-- 2. Read-only access for the public catalog tables the website needs ----------
DO $$
DECLARE
  t text;
  tables text[] := ARRAY[
    'canonical.institution_admissions',
    'canonical.institution_aliases',
    'canonical.institution_campus_life',
    'canonical.institution_completeness',
    'canonical.institution_demographics',
    'canonical.institution_financials',
    'canonical.institution_outcomes',
    'canonical.institution_programs',
    'canonical.institution_quality_scores',
    'canonical.institution_rankings',
    'canonical.institution_search_index',
    -- already RLS-on with no policy (detail page came back empty)
    'canonical.institution_deadlines',
    'canonical.institution_requirements'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass(t) IS NULL THEN
      RAISE NOTICE '161: % not found, skipped', t;
    ELSE
      EXECUTE format('DROP POLICY IF EXISTS catalog_public_read ON %s', t);
      EXECUTE format('CREATE POLICY catalog_public_read ON %s FOR SELECT TO PUBLIC USING (true)', t);
    END IF;
  END LOOP;
END
$$;

-- 3. Take write grants away from the API roles ---------------------------------
--    RLS already blocks INSERT/UPDATE/DELETE without a policy, but TRUNCATE
--    ignores RLS, so revoke the grants as well.
DO $$
DECLARE
  t text;
  r text;
  tables text[] := ARRAY[
    'public.chancing_history',
    'canonical.data_quality_snapshots',
    'canonical.eu_admissions_profile',
    'canonical.india_admissions_profile',
    'canonical.india_financial_aid',
    'canonical.institution_admissions',
    'canonical.institution_admissions_merge_archive',
    'canonical.institution_aliases',
    'canonical.institution_campus_life',
    'canonical.institution_completeness',
    'canonical.institution_completeness_merge_archive',
    'canonical.institution_deadlines',
    'canonical.institution_demographics',
    'canonical.institution_embeddings',
    'canonical.institution_financials',
    'canonical.institution_financials_merge_archive',
    'canonical.institution_merge_history',
    'canonical.institution_outcomes',
    'canonical.institution_placements',
    'canonical.institution_programs',
    'canonical.institution_quality_scores',
    'canonical.institution_rankings',
    'canonical.institution_rankings_merge_archive',
    'canonical.institution_requirements',
    'canonical.institution_search_index',
    'canonical.masters_admission_datapoints',
    'canonical.masters_program_deadlines',
    'canonical.masters_program_pathways',
    'canonical.masters_programs',
    'canonical.masters_scrape_log',
    'canonical.scraper_execution_history',
    'canonical.stg_institution_candidates',
    'canonical.stg_institution_matches',
    'canonical.uk_admissions_profile',
    'canonical.uk_financial_support',
    'canonical.us_admissions_profile',
    'canonical.us_financial_aid',
    'archive.masters_pathways'
  ];
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
    FOREACH t IN ARRAY tables LOOP
      CONTINUE WHEN to_regclass(t) IS NULL;
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON %s FROM %I', t, r);
    END LOOP;
  END LOOP;
END
$$;

-- 4. Views run with the caller's rights, so RLS on the tables beneath applies --
DO $$
DECLARE
  v text;
  views text[] := ARRAY[
    'public.clean_colleges',
    'public.colleges_canonical',
    'public.colleges_full',
    'public.colleges_public',
    'public.mv_college_cards',
    'canonical.v_college_cards_extended',
    'canonical.v_data_quality_summary'
  ];
BEGIN
  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE NOTICE '161: Postgres older than 15, security_invoker not supported, views left as they are';
    RETURN;
  END IF;
  FOREACH v IN ARRAY views LOOP
    IF to_regclass(v) IS NULL THEN
      RAISE NOTICE '161: view % not found, skipped', v;
    ELSE
      EXECUTE format('ALTER VIEW %s SET (security_invoker = true)', v);
    END IF;
  END LOOP;
END
$$;

-- ROLLBACK (run by hand if needed):
--   ALTER VIEW <each view above> RESET (security_invoker);
--   DROP POLICY IF EXISTS catalog_public_read ON <each table in step 2>;
--   ALTER TABLE <each table in step 1> DISABLE ROW LEVEL SECURITY;
--   GRANT INSERT, UPDATE, DELETE, TRUNCATE ON <each table in step 3> TO anon, authenticated;
--   DELETE FROM migrations WHERE filename = '161_rls_lockdown_canonical_and_views.sql';
