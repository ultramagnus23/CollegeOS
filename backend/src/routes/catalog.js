/**
 * Read-only catalog API: POST /api/catalog/batch
 *
 * Lets the website read the public college catalog (the `canonical` schema)
 * through this backend instead of talking to Supabase's PostgREST directly.
 * That removes the last Supabase-only dependency, so the database can live on
 * any Postgres host (Neon, Supabase, self-hosted) behind DATABASE_URL.
 *
 * The frontend shim (src/lib/catalogClient.ts) mirrors the small subset of the
 * supabase-js query builder that src/lib/collegeService.ts uses and batches
 * every query issued in the same tick into one request.
 *
 * Safety model:
 *   - Only SELECTs on an allowlist of canonical tables/views, and calls to an
 *     allowlist of canonical functions with allowlisted parameter names.
 *   - Every identifier (table, column, function, parameter) must match a
 *     strict lowercase identifier regex AND is double-quoted.
 *   - Every value is a bound parameter ($n); nothing user-supplied is ever
 *     concatenated into SQL as a value.
 *   - Row caps and batch-size caps bound the cost of one request.
 * This is the same data the anon Supabase key can already read today.
 */
const express = require('express');
const db = require('../config/database');
const logger = require('../utils/logger');

const router = express.Router();

const SCHEMA = 'canonical';
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_ROWS = 1000;
const MAX_BATCH = 16;
const MAX_IN_VALUES = 1000;

const TABLES = new Set([
  'mv_college_cards',
  'institutions',
  'institution_identity_map',
  'institution_admissions',
  'institution_financials',
  'institution_outcomes',
  'institution_deadlines',
  'institution_requirements',
  'institution_rankings',
  'institution_demographics',
  'institution_campus_life',
  'institution_programs',
  'institution_completeness',
  'institution_quality_scores',
]);

const RPCS = {
  search_colleges: new Set([
    'p_q', 'p_keywords', 'p_country', 'p_max_tuition', 'p_min_acceptance',
    'p_max_acceptance', 'p_test_optional', 'p_sort', 'p_limit', 'p_offset',
    'p_program', 'p_institution_type',
  ]),
  search_institutions: new Set(['p_q', 'p_limit', 'p_offset']),
  get_distinct_state_regions: new Set(),
  get_distinct_country_codes: new Set(),
};

const OPS = new Set(['eq', 'gte', 'lte', 'ilike', 'in']);

class CatalogQueryError extends Error {}

function ident(name, what) {
  if (typeof name !== 'string' || !IDENT.test(name)) {
    throw new CatalogQueryError(`Invalid ${what}`);
  }
  return `"${name}"`;
}

function scalar(value) {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  throw new CatalogQueryError('Invalid filter value');
}

function buildWhere(filters, params) {
  if (filters === undefined) return '';
  if (!Array.isArray(filters)) throw new CatalogQueryError('Invalid filters');
  const clauses = filters.map((f) => {
    if (!f || !OPS.has(f.op)) throw new CatalogQueryError('Invalid filter operator');
    const col = ident(f.column, 'column');
    if (f.op === 'in') {
      if (!Array.isArray(f.value) || f.value.length > MAX_IN_VALUES) {
        throw new CatalogQueryError('Invalid in() list');
      }
      params.push(f.value.map(scalar));
      return `${col} = ANY($${params.length})`;
    }
    params.push(scalar(f.value));
    const sqlOp = { eq: '=', gte: '>=', lte: '<=', ilike: 'ILIKE' }[f.op];
    return `${col} ${sqlOp} $${params.length}`;
  });
  return clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
}

function buildSelect(spec) {
  if (!TABLES.has(spec.table)) throw new CatalogQueryError('Unknown table');
  const table = `"${SCHEMA}".${ident(spec.table, 'table')}`;
  if (!Array.isArray(spec.columns) || spec.columns.length === 0 || spec.columns.length > 80) {
    throw new CatalogQueryError('Invalid column list');
  }
  const columns = spec.columns.map((c) => ident(c, 'column')).join(', ');

  const params = [];
  const where = buildWhere(spec.filters, params);

  let orderBy = '';
  if (spec.order !== undefined) {
    if (!Array.isArray(spec.order) || spec.order.length > 4) throw new CatalogQueryError('Invalid order');
    const parts = spec.order.map((o) => {
      const dir = o.ascending === false ? 'DESC' : 'ASC';
      // PostgREST default: NULLS LAST for ASC, NULLS FIRST for DESC.
      const nulls = typeof o.nullsFirst === 'boolean'
        ? (o.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST')
        : '';
      return `${ident(o.column, 'order column')} ${dir}${nulls}`;
    });
    if (parts.length) orderBy = ` ORDER BY ${parts.join(', ')}`;
  }

  const limit = Math.min(MAX_ROWS, Math.max(1, Number.isInteger(spec.limit) ? spec.limit : MAX_ROWS));
  const offset = Math.max(0, Number.isInteger(spec.offset) ? spec.offset : 0);
  const limitIdx = params.push(limit);
  const offsetIdx = params.push(offset);

  // row_to_json makes Postgres serialize values (numeric -> JSON number, uuid
  // -> string, jsonb -> object) exactly the way PostgREST does, so the
  // frontend sees identical shapes from either source.
  const sql =
    `SELECT row_to_json(t) AS r FROM (SELECT ${columns} FROM ${table}${where}${orderBy}` +
    ` LIMIT $${limitIdx} OFFSET $${offsetIdx}) t`;

  let countSql = null;
  let countParams = null;
  if (spec.count) {
    countParams = [];
    countSql = `SELECT count(*)::bigint AS n FROM ${table}${buildWhere(spec.filters, countParams)}`;
  }
  return { sql, params, countSql, countParams };
}

function buildRpc(spec) {
  const allowed = RPCS[spec.fn];
  if (!allowed) throw new CatalogQueryError('Unknown function');
  const args = spec.args && typeof spec.args === 'object' ? spec.args : {};
  const params = [];
  const named = Object.entries(args).map(([name, value]) => {
    if (!allowed.has(name)) throw new CatalogQueryError('Unknown function parameter');
    params.push(Array.isArray(value) ? value.map(scalar) : scalar(value));
    return `${ident(name, 'parameter')} => $${params.length}`;
  });
  const sql =
    // The subquery makes `r` a row even when the function returns a single
    // column (FROM fn() r would bind r to the bare scalar).
    `SELECT row_to_json(r) AS r FROM (SELECT * FROM "${SCHEMA}".${ident(spec.fn, 'function')}(${named.join(', ')})` +
    ` LIMIT ${MAX_ROWS}) r`;
  return { sql, params };
}

async function runOne(pool, spec) {
  if (!spec || typeof spec !== 'object') throw new CatalogQueryError('Invalid query');
  if (spec.kind === 'rpc') {
    const { sql, params } = buildRpc(spec);
    const { rows } = await pool.query(sql, params);
    return { data: rows.map((row) => row.r), count: null };
  }
  if (spec.kind === 'select') {
    const { sql, params, countSql, countParams } = buildSelect(spec);
    const [dataRes, countRes] = await Promise.all([
      pool.query(sql, params),
      countSql ? pool.query(countSql, countParams) : Promise.resolve(null),
    ]);
    const data = dataRes.rows.map((row) => row.r);
    const count = countRes ? Number(countRes.rows[0].n) : null;
    if (spec.single) return { data: data[0] ?? null, count };
    return { data, count };
  }
  throw new CatalogQueryError('Invalid query kind');
}

router.post('/batch', async (req, res) => {
  const queries = req.body && req.body.queries;
  if (!Array.isArray(queries) || queries.length === 0 || queries.length > MAX_BATCH) {
    return res.status(400).json({ success: false, message: `Send 1-${MAX_BATCH} queries` });
  }

  const pool = db.getDatabase();
  const results = await Promise.all(queries.map(async (spec) => {
    try {
      return await runOne(pool, spec);
    } catch (err) {
      if (err instanceof CatalogQueryError) {
        return { data: null, count: null, error: { message: err.message, code: 'CATALOG_BAD_QUERY' } };
      }
      logger.error('catalog.query_failed', { error: err.message, code: err.code });
      return { data: null, count: null, error: { message: 'Catalog query failed', code: err.code || 'CATALOG_DB_ERROR' } };
    }
  }));

  return res.json({ results });
});

module.exports = router;
module.exports._internal = { buildSelect, buildRpc, CatalogQueryError };
