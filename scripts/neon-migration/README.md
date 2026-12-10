# Moving the CollegeOS database from Supabase to Neon

Supabase Free stops at 500 MB of database size. The July 2026 audit measured
616 MB (`docs/audits/DB_SIZE_AUDIT_2026-07-12.md`), so new scraper data can't
land. Neon Free gives 1 GB per project, with pgvector, pg_trgm and unaccent.

Nothing in this PR changes production on merge:

- The backend gains a read-only `POST /api/catalog/batch` route. It is unused
  until the frontend switch below is turned on.
- The website keeps reading from Supabase until `VITE_CATALOG_SOURCE=api` is
  set in Vercel.
- The scripts here only run when you run them, with URLs you pass in.

## What talks to the database today

| Piece | How it connects | What changes |
|---|---|---|
| Backend on Render | `DATABASE_URL` (plain Postgres) | Swap the URL to Neon |
| GitHub Actions (about 14 workflows) | secrets `SUPABASE_DB_URL` and `DATABASE_URL` | Swap both secrets to Neon |
| Website on Vercel | Supabase REST (`VITE_SUPABASE_URL`, anon key) for the college catalog | Set `VITE_CATALOG_SOURCE=api`, so it reads through the backend instead |
| Auth | Own JWT tables (`users`, `refresh_tokens`), not Supabase Auth | Nothing, they move with the data |
| Old one-off scripts (`scraper/fill_missing.py`, `backend/data/seed*.py`) | Supabase REST | Not used by any workflow. They won't work against Neon; leave them or port later |

Neon also has a Data API, but the catalog route is simpler and keeps the
anon key off the public internet.

## Before you start

1. Install a Postgres client whose major version is at least the server's
   (`pg_dump --version`). If unsure, use Docker:
   `docker run --rm -it -v "$PWD":/w -w /w postgres:17 bash`.
2. Get the Supabase **direct** connection string (Settings > Database, port
   5432, not the 6543 pooler). It goes in `SOURCE_URL`.
3. Run the size report on Supabase to see today's real number:

   ```bash
   psql "$SOURCE_URL" -f scripts/neon-migration/00_size_report.sql
   ```

4. Create a Neon project (you do this, it needs your account):
   - Postgres version equal to or newer than Supabase's (`SHOW server_version;`).
   - Region: the one closest to the Render service (Render shows its region on the
     service page; `render.yaml` doesn't set one).
     Database and backend in the same region matters more than closeness to users.
   - Copy the **direct** (non-pooled) URL for the copy, and the **pooled** URL for the app.
5. Pause the scrapers during the copy so no writes are lost: disable the
   scheduled workflows in GitHub (Actions > each workflow > Disable) or just
   avoid the 02:00 to 06:30 UTC window when they run.

## Copy

```bash
export SOURCE_URL='postgresql://postgres:...@db.<ref>.supabase.co:5432/postgres?sslmode=require'
export TARGET_URL='postgresql://neondb_owner:...@ep-....aws.neon.tech/neondb?sslmode=require'
./scripts/neon-migration/02_copy.sh
```

What it does:

1. `pg_dump` of the `public` and `canonical` schemas (add `INCLUDE_ARCHIVE=1`
   to also bring `archive`; by default it stays behind to save space).
2. `01_prepare_target.sql`: creates the roles (`anon`, `authenticated`,
   `service_role`) and the small `auth.users` stub that some foreign keys and
   policies refer to.
3. Creates each extension in the same schema it lives in on Supabase.
4. `pg_restore` with errors written to `restore.log`. Expect one harmless line,
   `schema "public" already exists`.
5. `03_post_restore.sql`: refreshes the materialized views and runs `ANALYZE`.
6. `04_verify.sh`: exact row counts for every table on both sides. It exits
   non-zero on any mismatch.

Options: `JOBS=4` (parallel restore), `SKIP_DATA_TABLES="public.chancing_audit_log"`
(copy the table but not its rows), `DUMP_FILE`, `LOG_DIR`.

Tested locally on Postgres 16 with a schema that mimics Supabase (roles,
`extensions` schema, RLS policy, `auth.users` foreign key, materialized view,
functions using `similarity` and `unaccent`): restore clean, row counts match.
The pgvector part was not tested locally because the test machine has no
pgvector build; check `restore.log` for `vector` errors on the real run.

## Switch over

Do these in order. Supabase stays untouched, so rolling back is putting the
old values back.

1. **Render**: set `DATABASE_URL` to the Neon **pooled** URL with
   `?sslmode=require`. The backend turns on SSL for `*.neon.tech` already.
   Redeploy. Migrations run on boot; they should all report as already applied.
2. **GitHub secrets**: set `SUPABASE_DB_URL` and `DATABASE_URL` to the Neon
   URL (the direct one is safer for long scraper sessions). Re-enable the
   workflows. Run `canonical-data-refresh` once by hand and check it passes.
3. **Railway**, if anything still runs there: same swap.
4. **Vercel**: add `VITE_CATALOG_SOURCE=api` and redeploy. The college list,
   search and detail pages now read through `/api/catalog/batch`. Check
   `/colleges`, a search with an apostrophe (St. John's), and a college page.
5. Leave Supabase running for a week as a fallback, then pause it.

### Things that change after the switch

- **Cold starts**: the website now waits on Render for catalog reads. Render
  Free sleeps after inactivity, so the first page after a quiet spell is
  slower. Neon also sleeps after 5 idle minutes and takes a moment to wake.
- **Neon compute hours**: Free gives 100 CU-hours per project a month. Every
  scheduled workflow and every visit after a quiet spell wakes the database.
  Keep the compute size at the minimum in the Neon console so the hours last.
- **Rate limit**: the catalog route has its own limit (900 requests per 15
  minutes per IP) because one page load sends several reads.

## Optional: shrink the embeddings

`05_optional_halfvec.sql` stores the 768-number embeddings at half precision.
That roughly halves the 69 MB embeddings table and its index. The code casts to
`::vector` in `embeddingService.js` (lines 105, 129, 131) and
`hybridRetrieval.js` (lines 46, 59); those must change to `::halfvec` in the
same deploy. Not done in this PR.

## How fast it grows

Last measured size: 616 MB (July 12, 2026). Today's number comes from
`00_size_report.sql`.

- Most growth comes from `canonical.institution_programs` (about 0.8 KB a row
  with indexes; 83 MB at 107,659 rows) and new embeddings.
- The week of July 12 the scrapers added about 24,000 program rows, roughly
  20 MB in one week. The weekly and daily refreshes mostly update existing rows.

| If growth looks like | Room on Neon Free (about 400 MB) lasts |
|---|---|
| Mostly refreshes, 5 to 15 MB a month | 2 years or more |
| New scraper sources every month, about 40 MB a month | about 10 months |
| A July-style burst every week, about 80 MB a month | about 5 months |

Free space you can win back without paying:

- Drop the legacy `public.college*` tables (about 100 MB) once the backend
  reads only from `canonical` ("Batch D" in the audit).
- Drop indexes the size report lists as never used (about 40 MB in July,
  `idx_programs_name_trgm` alone is 13 MB). Check each before dropping.
- The halfvec change above (about 30 MB).
- Leave `archive` out of Neon (default).

## When 1 GB isn't enough

| Option | Storage | Cost | Trade-off |
|---|---|---|---|
| Neon Launch (same project, add a card) | no cap | $0.35 per GB-month plus $0.106 per CU-hour, no minimum | No second move. A 2 GB database costs $0.70 a month for storage; compute is the bigger part |
| Second free Neon project | 1 GB more (20 GB across projects) | $0 | Two connections, no joins between them. Only worth it for something separate, like embeddings |
| Postgres + pgvector on Oracle Cloud Always Free | 200 GB block storage, 2 Arm cores, 12 GB RAM | $0 | You run the server: backups, updates, security. Oracle may reclaim instances that look idle for 7 days |
| Supabase Pro | 8 GB | $25 a month | No move at all, but the most expensive |
| Prisma Postgres Free | 2 GB | $0 | Every query stops after 200k operations a month. Not suitable |
| Aiven Free | 1 GB | $0 | Same size as Neon, 20 connections, no pooling |

Prices from each provider's own pricing page, December 2026.
