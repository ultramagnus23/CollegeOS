#!/usr/bin/env bash
# 02_copy.sh — copy the CollegeOS database from Supabase to Neon.
#
#   SOURCE_URL='postgresql://postgres.<ref>:<pw>@aws-...pooler.supabase.com:5432/postgres' \
#   TARGET_URL='postgresql://<user>:<pw>@ep-....neon.tech/neondb?sslmode=require' \
#   scripts/neon-migration/02_copy.sh
#
# Use DIRECT / session connections for both (Supabase session pooler on port
# 5432, Neon URL WITHOUT "-pooler"): pg_dump/pg_restore do not work through a
# transaction pooler.
#
# Reads only from SOURCE. Writes only to TARGET. Never drops anything.
#
# Options (env vars):
#   INCLUDE_ARCHIVE=1   also copy the `archive` schema (retired tables, migration
#                       150). Default: skipped, it is dead data and costs space.
#   SKIP_DATA_TABLES="public.college_majors public.colleges_comprehensive"
#                       copy these tables' structure but not their rows (for
#                       legacy tables the app no longer reads).
#   DUMP_FILE=path      where to keep the dump (default ./collegeos-<date>.dump)
#   JOBS=4              parallel restore jobs
set -euo pipefail

: "${SOURCE_URL:?Set SOURCE_URL to the Supabase direct/session connection string}"
: "${TARGET_URL:?Set TARGET_URL to the Neon direct (non-pooler) connection string}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DUMP_FILE="${DUMP_FILE:-./collegeos-$(date +%Y%m%d-%H%M).dump}"
JOBS="${JOBS:-4}"
LOG_DIR="${LOG_DIR:-./neon-migration-logs}"
mkdir -p "$LOG_DIR"

need() { command -v "$1" >/dev/null 2>&1 || { echo "Missing $1 (install PostgreSQL client tools)" >&2; exit 1; }; }
need pg_dump; need pg_restore; need psql

server_major() { psql "$1" -Atqc "SHOW server_version_num" | cut -c1-2; }
client_major() { pg_dump --version | grep -oE '[0-9]+' | head -1; }

SRC_MAJOR="$(server_major "$SOURCE_URL")"
TGT_MAJOR="$(server_major "$TARGET_URL")"
CLI_MAJOR="$(client_major)"
echo "Source Postgres $SRC_MAJOR, target Postgres $TGT_MAJOR, pg_dump $CLI_MAJOR"
if [ "$CLI_MAJOR" -lt "$SRC_MAJOR" ] || [ "$CLI_MAJOR" -lt "$TGT_MAJOR" ]; then
  echo "pg_dump/pg_restore $CLI_MAJOR is older than a server. Install client $((SRC_MAJOR > TGT_MAJOR ? SRC_MAJOR : TGT_MAJOR))+," >&2
  echo "or run inside Docker: docker run --rm -it -v \"\$PWD\":/w -w /w postgres:17 bash" >&2
  exit 1
fi
if [ "$TGT_MAJOR" -lt "$SRC_MAJOR" ]; then
  echo "Target Postgres ($TGT_MAJOR) is older than source ($SRC_MAJOR). Create the Neon project on Postgres $SRC_MAJOR or newer." >&2
  exit 1
fi

echo "== 1/6 Source size before copy =="
psql "$SOURCE_URL" -Atqc "SELECT pg_size_pretty(pg_database_size(current_database()))"

echo "== 2/6 Dumping public + canonical$( [ "${INCLUDE_ARCHIVE:-0}" = 1 ] && echo ' + archive') =="
SCHEMA_ARGS=(--schema=public --schema=canonical)
[ "${INCLUDE_ARCHIVE:-0}" = 1 ] && SCHEMA_ARGS+=(--schema=archive)
EXCLUDE_ARGS=()
for t in ${SKIP_DATA_TABLES:-}; do EXCLUDE_ARGS+=(--exclude-table-data="$t"); done

pg_dump "$SOURCE_URL" \
  --format=custom --compress=9 \
  --no-owner --no-privileges --no-publications --no-subscriptions \
  "${SCHEMA_ARGS[@]}" "${EXCLUDE_ARGS[@]}" \
  --file="$DUMP_FILE"
ls -lh "$DUMP_FILE"

echo "== 3/6 Preparing Neon (roles, auth stub, extensions) =="
psql "$TARGET_URL" -v ON_ERROR_STOP=1 -qf "$HERE/01_prepare_target.sql"

# Create each extension in the same schema it lives in on Supabase, because the
# dump refers to its types schema-qualified (e.g. extensions.vector(768)).
psql "$SOURCE_URL" -AtF' ' -c "
  SELECT e.extname, n.nspname
  FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname IN ('vector', 'pg_trgm', 'unaccent', 'pgcrypto', 'uuid-ossp', 'citext', 'fuzzystrmatch')
" | while read -r ext nsp; do
  [ -z "$ext" ] && continue
  echo "  extension $ext -> schema $nsp"
  psql "$TARGET_URL" -v ON_ERROR_STOP=1 -qc "CREATE SCHEMA IF NOT EXISTS \"$nsp\"; CREATE EXTENSION IF NOT EXISTS \"$ext\" SCHEMA \"$nsp\";"
done

# Functions that call similarity()/unaccent() unqualified must still find them.
DB_NAME="$(psql "$TARGET_URL" -Atqc 'SELECT current_database()')"
psql "$TARGET_URL" -qc "ALTER DATABASE \"$DB_NAME\" SET search_path = \"\$user\", public, extensions;"

echo "== 4/6 Restoring into Neon (errors go to $LOG_DIR/restore.log) =="
set +e
pg_restore --dbname="$TARGET_URL" \
  --no-owner --no-privileges --jobs="$JOBS" \
  "$DUMP_FILE" 2> "$LOG_DIR/restore.log"
RESTORE_RC=$?
set -e
if [ "$RESTORE_RC" -ne 0 ]; then
  echo "pg_restore reported problems (exit $RESTORE_RC). Errors:"
  grep -E "ERROR|error:" "$LOG_DIR/restore.log" | sort | uniq -c | sort -rn | head -30
  echo "Read the full list in $LOG_DIR/restore.log. 'already exists' lines for schema public are harmless."
fi

echo "== 5/6 Refreshing materialized views + ANALYZE =="
psql "$TARGET_URL" -v ON_ERROR_STOP=1 -f "$HERE/03_post_restore.sql"

echo "== 6/6 Verifying row counts =="
"$HERE/04_verify.sh"
