-- 01_prepare_target.sql
-- Run ONCE on the new, empty Neon database before restoring.
-- 02_copy.sh runs this for you. Safe to re-run.
--
-- Recreates the few Supabase-provided pieces the CollegeOS schema refers to,
-- so pg_restore can recreate every table, policy and foreign key unchanged.
-- Extensions themselves are created by 02_copy.sh in the SAME schema they
-- live in on the source (Supabase puts some in `extensions`, some in `public`),
-- because pg_dump writes column types schema-qualified (e.g. extensions.vector).

-- 1. Supabase API roles. RLS policies (migrations 040-153) name these roles.
--    On Neon nothing logs in as them; they only need to exist.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END
$$;

-- 2. Stub of Supabase's auth.users. Three legacy tables (migrations 058, 059,
--    085) declare FOREIGN KEY ... REFERENCES auth.users(id). CollegeOS uses its
--    own users table + JWTs, not Supabase Auth, so only the id column is needed
--    for those constraints to restore.
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);

-- 3. The schema Supabase keeps most extensions in.
CREATE SCHEMA IF NOT EXISTS extensions;
