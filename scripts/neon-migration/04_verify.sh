#!/usr/bin/env bash
# 04_verify.sh — compare exact row counts of every table in public + canonical
# between SOURCE_URL (Supabase) and TARGET_URL (Neon). Read-only on both.
# Exit code 0 = every table matches, 1 = at least one differs.
#
# Tables listed in SKIP_DATA_TABLES (see 02_copy.sh) are expected to be empty
# on the target and are reported as "skipped" instead of a mismatch.
set -euo pipefail
: "${SOURCE_URL:?Set SOURCE_URL}"
: "${TARGET_URL:?Set TARGET_URL}"

SCHEMAS="${VERIFY_SCHEMAS:-public canonical}"
SCHEMA_LIST="$(printf "'%s'," $SCHEMAS)"; SCHEMA_LIST="${SCHEMA_LIST%,}"

count_rows() {
  # Builds one UNION ALL query of exact counts for every base table, runs it.
  local url="$1" sql
  sql="$(psql "$url" -Atq -c "
    SELECT string_agg(
      format('SELECT %L AS t, count(*)::bigint AS n FROM %I.%I', schemaname || '.' || tablename, schemaname, tablename),
      ' UNION ALL ' ORDER BY schemaname, tablename)
    FROM pg_tables WHERE schemaname IN ($SCHEMA_LIST)")"
  [ -z "$sql" ] && return 0
  psql "$url" -AtF'|' -q -c "$sql"
}

SRC="$(mktemp)"; TGT="$(mktemp)"
trap 'rm -f "$SRC" "$TGT"' EXIT
count_rows "$SOURCE_URL" | sort > "$SRC"
count_rows "$TARGET_URL" | sort > "$TGT"

fail=0; ok=0
while IFS='|' read -r table n_src; do
  n_tgt="$(awk -F'|' -v t="$table" '$1 == t { print $2; exit }' "$TGT")"
  if [ -z "$n_tgt" ]; then
    echo "MISSING  $table (source has $n_src rows)"; fail=1
  elif [ "$n_src" != "$n_tgt" ]; then
    if [[ " ${SKIP_DATA_TABLES:-} " == *" $table "* ]] && [ "$n_tgt" = 0 ]; then
      echo "skipped  $table (structure only, by request)"
    else
      echo "DIFFERS  $table source=$n_src neon=$n_tgt"; fail=1
    fi
  else
    ok=$((ok + 1))
  fi
done < "$SRC"

echo "$ok tables match exactly."
if [ "$fail" -ne 0 ]; then
  echo "Some tables differ. If the scrapers wrote to Supabase during the copy, re-run 02_copy.sh into a fresh Neon branch." >&2
  exit 1
fi
echo "Row counts verified."
