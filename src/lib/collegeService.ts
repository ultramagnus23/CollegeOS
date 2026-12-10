import { supabase, isSupabaseConfigured as supabaseEnvConfigured, CollegeWithRelations } from './supabase';
import { catalogClient, CATALOG_SOURCE, type CatalogClient } from './catalogClient';
import { formatCountryName, normalizeCountryCode } from './country';
import {
  COLLEGE_CARD_COLUMNS,
  COLLEGE_DETAIL_SECTION_COLUMNS,
  FRONTEND_CANONICAL_RELATION,
  parseFrontendCollegeCardOrThrow,
  type CollegeDetailSection,
} from '../contracts/collegeContracts';
import type { FrontendCollegeCard } from '../contracts/frontendCollegeCardContract';
import { parseSearchQuery } from './searchQuery';
import type { VerificationStatus } from './verified_data_guards';

type CanonicalId = string | number;

const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const CANONICAL_DEBUG = import.meta.env.DEV || import.meta.env.VITE_CANONICAL_DEBUG === '1';
const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const detailCache = new Map<string, { expiresAt: number; value: CollegeRecord | null }>();

type CanonicalCardRow = FrontendCollegeCard;

interface CanonicalCollegeDetail {
  institution: Record<string, unknown>;
  admissions: Record<string, unknown>;
  financials: Record<string, unknown>;
  outcomes: Record<string, unknown>;
  deadlines: Array<Record<string, unknown>>;
  requirements: Array<Record<string, unknown>>;
  rankings: Array<Record<string, unknown>>;
  demographics: Record<string, unknown>;
  campus_life: Record<string, unknown>;
  programs: Array<Record<string, unknown>>;
  completeness: Record<string, unknown>;
  quality_scores: Record<string, unknown>;
}

export type CollegeRecord = CollegeWithRelations | CanonicalCollegeDetail;

// VITE_CATALOG_SOURCE=api reads the catalog through the backend
// (POST /api/catalog/batch), so the database can live on any Postgres host.
// Anything else keeps the original direct-to-Supabase reads.
const isSupabaseConfigured = CATALOG_SOURCE === 'api' || supabaseEnvConfigured;

function requireClient(): CatalogClient {
  if (CATALOG_SOURCE === 'api') return catalogClient;
  if (!supabase) {
    throw new Error('Supabase client is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, or VITE_CATALOG_SOURCE=api.');
  }
  // supabase-js exposes a superset of the builder methods CatalogClient declares.
  return supabase as unknown as CatalogClient;
}

function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  return fn().finally(() => {
    const ms = Math.round(performance.now() - started);
    console.info(`[collegeService] ${label} ${ms}ms`);
  });
}

function debugCanonical(label: string, payload: Record<string, unknown>) {
  if (!CANONICAL_DEBUG) return;
  console.debug(`[collegeService][debug] ${label}`, payload);
}

function normalizeOrder(sortBy?: string): { column: string; ascending: boolean } {
  switch (sortBy) {
    case 'acceptance_rate':
      return { column: 'acceptance_rate', ascending: true };
    case 'tuition':
      return { column: 'cost_of_attendance', ascending: true };
    case 'ranking':
      return { column: 'global_rank', ascending: true };
    case 'popularity':
      return { column: 'popularity_score', ascending: false };
    case 'name':
    default:
      return { column: 'canonical_name', ascending: true };
  }
}

function firstDefined<T>(...values: Array<T | null | undefined>): T | null {
  for (const value of values) {
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

// canonical.institution_campus_life.housing_guarantee is stored as TEXT ('true'/'false'),
// not BOOLEAN — a migration 127 ADD COLUMN ... BOOLEAN silently no-op'd against the
// existing TEXT column. Parse explicitly here rather than passing the raw string through
// str(), which would make the literal string 'false' render as truthy in the UI.
function textBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

async function resolveInstitutionId(id: CanonicalId): Promise<CanonicalId | null> {
  const client = requireClient();
  const rawId = String(id).trim();
  if (!rawId) return null;

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawId);
  if (isUuid) return rawId;

  const { data } = await client
    .schema('canonical')
    .from('institution_identity_map')
    .select('institution_id')
    .eq('source_pk', rawId)
    .limit(1)
    .maybeSingle();

  return data?.institution_id ?? null;
}

// Ranked entity resolution via canonical.search_institutions (migration 104):
// exact > alias/acronym > prefix > fuzzy (trigram), popularity tie-break. Returns
// ids in relevance order. Falls back to a normalized-name substring match if the
// RPC is unavailable (e.g. not yet deployed).
async function getSearchIndexInstitutionIds(query: string): Promise<CanonicalId[]> {
  const client = requireClient();
  const normalized = query.trim();
  if (!normalized) return [];

  const { data, error } = await client
    .schema('canonical')
    .rpc('search_institutions', { p_q: normalized, p_limit: 250, p_offset: 0 });

  if (!error && Array.isArray(data)) {
    return data
      .map((row: { institution_id: CanonicalId }) => row.institution_id)
      .filter(Boolean);
  }

  if (error) debugCanonical('search_rpc_fallback', { message: error.message });
  const { data: fb } = await client
    .schema('canonical')
    .from('institutions')
    .select('id')
    .ilike('normalized_name', `%${normalized.toLowerCase()}%`)
    .limit(250);
  return (fb ?? []).map((row: { id: CanonicalId }) => row.id).filter(Boolean);
}

// UI sort values (Colleges.tsx's <select>) -> RPC p_sort values. 'name' has no
// RPC case (alphabetical sort is only meaningful for the no-query browse path,
// which uses the direct query builder's canonical_name ordering instead).
const UI_SORT_TO_RPC_SORT: Record<string, string> = {
  acceptance_rate: 'acceptance',
  tuition: 'tuition',
  ranking: 'ranking',
  popularity: 'popularity',
};

// Discovery search: parse the natural-language query into structured params and
// resolve ranked ids via canonical.search_colleges (entity + keyword/major +
// filters + intent sort). Falls back to entity-only resolution if unavailable.
// p_q may be null (used for the "browse with composite sort, no search text"
// case — e.g. Popular sort with an empty search box — since the RPC's WHERE
// clause treats a null/empty p_q as "match everything").
async function resolveSearchIds(query: string | null, filters: CollegeFilters): Promise<CanonicalId[]> {
  const client = requireClient();
  const parsed = query ? parseSearchQuery(query) : null;
  // An explicit sort the user picked from the dropdown always wins over the
  // natural-language-guessed sort (e.g. typing "cheap mit" while "Ranking" is
  // selected in the dropdown should still sort by ranking).
  const explicitSort = filters.sortBy ? UI_SORT_TO_RPC_SORT[filters.sortBy] : undefined;
  const { data, error } = await client.schema('canonical').rpc('search_colleges', {
    p_q: parsed?.entity ?? null,
    p_keywords: parsed?.keywords ?? null,
    p_country: filters.country ?? parsed?.country ?? null,
    p_max_tuition: filters.maxTuition ?? parsed?.maxTuition ?? null,
    p_min_acceptance: filters.minAcceptance ?? null,
    p_max_acceptance: filters.maxAcceptance ?? null,
    p_test_optional: parsed?.testOptional ?? null,
    p_sort: explicitSort ?? parsed?.sort ?? 'relevance',
    p_limit: 500,
    p_offset: 0,
    p_program: filters.program ?? null,
    p_institution_type: filters.type ?? null,
  });

  if (!error && Array.isArray(data)) {
    return data.map((row: { institution_id: CanonicalId }) => row.institution_id).filter(Boolean);
  }
  if (error) debugCanonical('search_colleges_fallback', { message: error.message });
  return query ? getSearchIndexInstitutionIds(query) : [];
}

async function enrichCardRows(baseRows: CanonicalCardRow[]): Promise<Array<Record<string, unknown>>> {
  const byCountry = new Map<string, { total: number; missingAdmissions: number; missingFinancials: number }>();
  const rows = baseRows.map((row) => {
    const countryCode = String(row.country_code ?? '').toUpperCase() || 'UNKNOWN';
    const acc = byCountry.get(countryCode) ?? { total: 0, missingAdmissions: 0, missingFinancials: 0 };
    acc.total += 1;
    const metadata = asRecord(row.metadata);
    const admissions = asRecord(metadata.admissions);
    const financials = asRecord(metadata.financials);
    const outcomes = asRecord(metadata.outcomes);
    const completeness = asRecord(metadata.completeness);
    const quality = asRecord(metadata.quality_scores);
    if (Object.keys(admissions).length === 0) acc.missingAdmissions += 1;
    if (Object.keys(financials).length === 0) acc.missingFinancials += 1;
    byCountry.set(countryCode, acc);
    return {
      ...row,
      sat_50: num(firstDefined(admissions.sat_50, row.sat_50)),
      act_50: num(firstDefined(admissions.act_50, row.act_50)),
      test_optional: bool(admissions.test_optional),
      tuition_international: num(firstDefined(financials.tuition_international, row.tuition_international)),
      cost_of_attendance: num(firstDefined(financials.cost_of_attendance, row.cost_of_attendance)),
      merit_scholarship_flag: bool(financials.merit_scholarship_flag),
      need_blind_flag: bool(financials.need_blind_flag),
      international_aid_available: bool(metadata.international_aid_available),
      graduation_rate_6yr: num(outcomes.graduation_rate_6yr),
      median_start_salary: num(firstDefined(outcomes.median_start_salary, row.median_start_salary)),
      completeness_score: num(completeness.overall_score),
      freshness_score: num(quality.freshness_score),
      data_quality_score: num(quality.final_quality_score),
    };
  });
  debugCanonical('card_hydration_summary', {
    countries: [...byCountry.entries()].map(([country_code, stat]) => ({ country_code, ...stat })),
  });
  return rows;
}

function buildDeadlineTemplates(deadlines: Array<Record<string, unknown>>): Record<string, { date: string; type: string }> | undefined {
  const templates: Record<string, { date: string; type: string }> = {};
  for (const item of deadlines) {
    const type = String(item.deadline_type ?? '').trim();
    const date = String(item.deadline_date ?? '').trim();
    if (!type || !date) continue;
    if (/regular/i.test(type) && !templates.regularDecision) templates.regularDecision = { date, type };
    if (/early\s*decision/i.test(type) && !templates.earlyDecision) templates.earlyDecision = { date, type };
    if (/early\s*action/i.test(type) && !templates.earlyAction) templates.earlyAction = { date, type };
  }
  return Object.keys(templates).length > 0 ? templates : undefined;
}

export interface CollegeFilters {
  query?: string;
  country?: string;
  state?: string;
  type?: string;
  setting?: string;
  program?: string;
  minAcceptance?: number;
  maxAcceptance?: number;
  maxTuition?: number;
  sortBy?: string;
  page?: number;
  pageSize?: number;
}

export interface SearchResult {
  data: CollegeRecord[];
  count: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export async function searchColleges(filters: CollegeFilters = {}): Promise<SearchResult> {
  const client = requireClient();
  const {
    query,
    country,
    minAcceptance,
    maxAcceptance,
    maxTuition,
    sortBy,
    page = 1,
    pageSize = PAGE_SIZE,
  } = filters;

  const safePage = Math.max(1, Number(page) || 1);
  const safePageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(pageSize) || PAGE_SIZE));
  const { column, ascending } = normalizeOrder(sortBy);

  return timed('searchColleges', async () => {
    // Relevance path: when a text query is present, resolve ranked ids first and
    // preserve that order (server-side .order would clobber relevance ranking).
    // Also routed through the RPC (with p_q=null, matching everything) for
    // 'popularity' sort and program filtering — neither has a real single-column
    // equivalent the direct query builder below can express: popularity_score is
    // 0 for 99.99% of institutions (no real signal to sort by directly), and the
    // program filter needs an EXISTS join against institution_programs.
    let rankedIds: CanonicalId[] | null = null;
    const needsRpc = Boolean(query?.trim()) || sortBy === 'popularity' || Boolean(filters.program) || Boolean(filters.type);
    if (needsRpc) {
      rankedIds = await resolveSearchIds(query?.trim() || null, filters);
      if (rankedIds.length === 0) {
        return { data: [], count: 0, page: safePage, pageSize: safePageSize, totalPages: 1 };
      }
    }

    let q = client.schema('canonical').from('mv_college_cards').select(COLLEGE_CARD_COLUMNS, { count: 'estimated' });
    if (rankedIds) q = q.in('id', rankedIds as string[]);
    if (country) q = q.eq('country_code', country);
    if (minAcceptance !== undefined) q = q.gte('acceptance_rate', minAcceptance);
    if (maxAcceptance !== undefined) q = q.lte('acceptance_rate', maxAcceptance);
    if (maxTuition !== undefined) q = q.lte('cost_of_attendance', maxTuition);
    // institution_type casing is inconsistent across ingestion sources
    // ("Public" vs "public") — ILIKE (no wildcards) does an exact,
    // case-insensitive match instead of silently missing half the real rows.
    if (filters.type && !rankedIds) q = q.ilike('institution_type', filters.type);

    if (rankedIds) {
      // The RPC already applied every filter and produced ranked ids, so hydrate
      // ONLY the current page's cards (not all matches) — fetching hundreds of wide
      // metadata rows per keystroke was the main search-latency cost.
      const total = rankedIds.length;
      const fromIdx = (safePage - 1) * safePageSize;
      const pageIds = rankedIds.slice(fromIdx, fromIdx + safePageSize);
      if (pageIds.length === 0) {
        return { data: [], count: total, page: safePage, pageSize: safePageSize, totalPages: Math.max(1, Math.ceil(total / safePageSize)) };
      }
      const { data, error } = await client
        .schema('canonical')
        .from('mv_college_cards')
        .select(COLLEGE_CARD_COLUMNS)
        .in('id', pageIds as string[]);
      if (error) throw error;
      const parsedRows = (data ?? []).map((raw) => parseFrontendCollegeCardOrThrow(raw as unknown)) as CanonicalCardRow[];
      const enrichedRows = await enrichCardRows(parsedRows);
      const rankIndex = new Map(pageIds.map((id, idx) => [String(id), idx]));
      const ordered = enrichedRows.sort(
        (a, b) => (rankIndex.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) - (rankIndex.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER),
      );
      return {
        data: ordered as CollegeRecord[],
        count: total,
        page: safePage,
        pageSize: safePageSize,
        totalPages: Math.max(1, Math.ceil(total / safePageSize)),
      };
    }

    const from = (safePage - 1) * safePageSize;
    const to = from + safePageSize - 1;

    // Secondary tiebreaker on `id` guarantees a deterministic row order across
    // separate paginated calls — without it, ties on the primary sort column
    // (e.g. many institutions sharing the same canonical_name-adjacent value,
    // or NULL cost_of_attendance/acceptance_rate) can return overlapping or
    // skipped rows between pages, since Postgres doesn't guarantee stable
    // ordering among ties across independent query executions.
    const { data, error, count } = await q.order(column, { ascending }).order('id', { ascending: true }).range(from, to);
    if (error) throw error;

    const parsedRows = (data ?? []).map((raw) => parseFrontendCollegeCardOrThrow(raw as unknown)) as CanonicalCardRow[];

    const enrichedRows = await enrichCardRows(parsedRows);
    const sortedRows =
      sortBy === 'ranking'
        ? [...enrichedRows].sort((a, b) => (num(a.global_rank) ?? 999999) - (num(b.global_rank) ?? 999999))
        : enrichedRows;

    const total = count ?? 0;
    return {
      data: sortedRows as CollegeRecord[],
      count: total,
      page: safePage,
      pageSize: safePageSize,
      totalPages: Math.max(1, Math.ceil(total / safePageSize)),
    };
  });
}

export async function getCollegeById(id: CanonicalId, sections?: CollegeDetailSection[]): Promise<CollegeRecord | null> {
  const client = requireClient();
  return timed('getCollegeById', async () => {
    const institutionId = await resolveInstitutionId(id);
    if (!institutionId) return null;
    const allSections: CollegeDetailSection[] = [
      'institution', 'admissions', 'financials', 'outcomes', 'deadlines', 'requirements',
      'rankings', 'demographics', 'campus_life', 'programs', 'completeness', 'quality_scores',
    ];
    const requestedSections = sections && sections.length > 0
      ? [...new Set(['institution', ...sections])]
      : allSections;
    const cacheKey = `${institutionId}:${requestedSections.join(',')}`;
    const cached = detailCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const include = (section: CollegeDetailSection) => requestedSections.includes(section);
    const [institutionRes, admissionsRes, financialsRes, outcomesRes, deadlinesRes, requirementsRes, rankingsRes, demographicsRes, campusLifeRes, programsRes, completenessRes, qualityRes] = await Promise.all([
      client.schema('canonical').from('institutions').select(COLLEGE_DETAIL_SECTION_COLUMNS.institution).eq('id', institutionId as string).maybeSingle(),
      include('admissions')
        ? client.schema('canonical').from('institution_admissions').select(COLLEGE_DETAIL_SECTION_COLUMNS.admissions).eq('institution_id', institutionId as string).order('data_year', { ascending: false, nullsFirst: false }).limit(1)
        : Promise.resolve({ data: [] }),
      include('financials')
        ? client.schema('canonical').from('institution_financials').select(COLLEGE_DETAIL_SECTION_COLUMNS.financials).eq('institution_id', institutionId as string).order('data_year', { ascending: false, nullsFirst: false }).limit(1)
        : Promise.resolve({ data: [] }),
      include('outcomes')
        ? client.schema('canonical').from('institution_outcomes').select(COLLEGE_DETAIL_SECTION_COLUMNS.outcomes).eq('institution_id', institutionId as string).order('data_year', { ascending: false, nullsFirst: false }).limit(1)
        : Promise.resolve({ data: [] }),
      include('deadlines')
        ? client.schema('canonical').from('institution_deadlines').select(COLLEGE_DETAIL_SECTION_COLUMNS.deadlines).eq('institution_id', institutionId as string).order('cycle_year', { ascending: false, nullsFirst: false })
        : Promise.resolve({ data: [] }),
      include('requirements')
        ? client.schema('canonical').from('institution_requirements').select(COLLEGE_DETAIL_SECTION_COLUMNS.requirements).eq('institution_id', institutionId as string)
        : Promise.resolve({ data: [] }),
      include('rankings')
        ? client.schema('canonical').from('institution_rankings').select(COLLEGE_DETAIL_SECTION_COLUMNS.rankings).eq('institution_id', institutionId as string).order('ranking_year', { ascending: false, nullsFirst: false })
        : Promise.resolve({ data: [] }),
      include('demographics')
        ? client.schema('canonical').from('institution_demographics').select(COLLEGE_DETAIL_SECTION_COLUMNS.demographics).eq('institution_id', institutionId as string).order('data_year', { ascending: false, nullsFirst: false }).limit(1)
        : Promise.resolve({ data: [] }),
      include('campus_life')
        ? client.schema('canonical').from('institution_campus_life').select(COLLEGE_DETAIL_SECTION_COLUMNS.campus_life).eq('institution_id', institutionId as string).limit(1)
        : Promise.resolve({ data: [] }),
      include('programs')
        ? client.schema('canonical').from('institution_programs').select(COLLEGE_DETAIL_SECTION_COLUMNS.programs).eq('institution_id', institutionId as string).order('program_name', { ascending: true })
        : Promise.resolve({ data: [] }),
      include('completeness')
        ? client.schema('canonical').from('institution_completeness').select(COLLEGE_DETAIL_SECTION_COLUMNS.completeness).eq('institution_id', institutionId as string).maybeSingle()
        : Promise.resolve({ data: null }),
      include('quality_scores')
        ? client.schema('canonical').from('institution_quality_scores').select(COLLEGE_DETAIL_SECTION_COLUMNS.quality_scores).eq('institution_id', institutionId as string).maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    if (institutionRes.error) throw institutionRes.error;
    if (!institutionRes.data) return null;

    const detail = {
      institution: institutionRes.data as Record<string, unknown>,
      admissions: (admissionsRes.data?.[0] ?? {}) as Record<string, unknown>,
      financials: (financialsRes.data?.[0] ?? {}) as Record<string, unknown>,
      outcomes: (outcomesRes.data?.[0] ?? {}) as Record<string, unknown>,
      deadlines: (deadlinesRes.data ?? []) as Array<Record<string, unknown>>,
      requirements: (requirementsRes.data ?? []) as Array<Record<string, unknown>>,
      rankings: (rankingsRes.data ?? []) as Array<Record<string, unknown>>,
      demographics: (demographicsRes.data?.[0] ?? {}) as Record<string, unknown>,
      campus_life: (campusLifeRes.data?.[0] ?? {}) as Record<string, unknown>,
      programs: (programsRes.data ?? []) as Array<Record<string, unknown>>,
      completeness: (completenessRes.data ?? {}) as Record<string, unknown>,
      quality_scores: (qualityRes.data ?? {}) as Record<string, unknown>,
    } satisfies CanonicalCollegeDetail;

    const institution = detail.institution as Record<string, unknown>;
    debugCanonical('detail_hydration', {
      institution_id: institution.id ?? institutionId,
      country_code: institution.country_code ?? null,
      admissions_present: Object.keys(detail.admissions ?? {}).length > 0,
      financials_present: Object.keys(detail.financials ?? {}).length > 0,
      rankings_count: Array.isArray(detail.rankings) ? detail.rankings.length : 0,
      completeness_score: (detail.completeness as Record<string, unknown>)?.overall_score ?? null,
      quality_score: (detail.quality_scores as Record<string, unknown>)?.final_quality_score ?? null,
    });

    detailCache.set(cacheKey, { value: detail, expiresAt: Date.now() + DETAIL_CACHE_TTL_MS });
    return detail;
  });
}

export async function getCollegeByName(name: string): Promise<CollegeRecord | null> {
  const result = await searchColleges({ query: name, page: 1, pageSize: 1 });
  return result.data[0] ?? null;
}

export async function compareColleges(ids: CanonicalId[]): Promise<CollegeRecord[]> {
  if (ids.length === 0) return [];
  const rows = await Promise.all(ids.slice(0, 4).map((id) => getCollegeById(id)));
  return rows.filter(Boolean) as CollegeRecord[];
}

export async function getFeaturedColleges(limit = 12): Promise<CollegeRecord[]> {
  const result = await searchColleges({ page: 1, pageSize: Math.min(50, Math.max(1, limit)), sortBy: 'popularity' });
  return result.data;
}

export async function getCollegePrograms(collegeId: CanonicalId): Promise<Map<string, string[]>> {
  const detail = await getCollegeById(collegeId);
  const grouped = new Map<string, string[]>();
  if (!detail || !('programs' in detail) || !Array.isArray(detail.programs)) return grouped;

  for (const item of detail.programs as Array<Record<string, unknown>>) {
    const degree = str(item.degree_type) ?? 'Other';
    const program = str(item.program_name);
    if (!program) continue;
    if (!grouped.has(degree)) grouped.set(degree, []);
    grouped.get(degree)?.push(program);
  }

  return grouped;
}

export async function getDistinctStates(): Promise<string[]> {
  const client = requireClient();
  const { data, error } = await client.schema('canonical').rpc('get_distinct_state_regions');
  if (error) throw error;
  return (data ?? []).map((r: { state_region: string }) => r.state_region).filter(Boolean).sort();
}

// Uses a server-side SELECT DISTINCT RPC (migration 139) rather than sampling
// raw rows client-side: with ~6,237/8,500 institutions being US and no ORDER
// BY, a LIMIT-1000 sample could exhaust its budget on alphabetically-earlier
// countries before ever reaching a US row (DE+FR+GB+IN+KR alone sum past
// 1000), silently dropping "United States" from the filter dropdown.
export async function getDistinctCountries(): Promise<string[]> {
  const client = requireClient();
  const { data, error } = await client.schema('canonical').rpc('get_distinct_country_codes');
  if (error) throw error;
  debugCanonical('canonical_country_source', { relation: FRONTEND_CANONICAL_RELATION });
  return (data ?? []).map((r: { country_code: string }) => r.country_code).filter(Boolean).sort();
}

export { isSupabaseConfigured };

export function getAdmissions(college: CollegeRecord) {
  if ('admissions' in college) return college.admissions;
  return null;
}

export function getFinancials(college: CollegeRecord) {
  if ('financials' in college) return college.financials;
  return {
    tuition_in_state: (college as unknown as Record<string, unknown>).tuition_domestic ?? null,
    tuition_out_state: (college as unknown as Record<string, unknown>).tuition_domestic ?? null,
    tuition_international: (college as unknown as Record<string, unknown>).tuition_international ?? null,
    avg_net_price: null,
  };
}

export function getAcademics(college: CollegeRecord) {
  if ('outcomes' in college) return college.outcomes;
  return null;
}

export function getCampusLife(college: CollegeRecord) {
  if ('campus_life' in college) return college.campus_life;
  return (college as unknown as Record<string, unknown>).campus_life ?? null;
}

export function getDemographics(college: CollegeRecord) {
  if ('demographics' in college) return college.demographics;
  return null;
}

export function formatAcceptanceRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return 'N/A';
  const pct = rate <= 1 ? rate * 100 : rate;
  return `${pct.toFixed(1)}%`;
}

export function formatUSD(amount: number | null | undefined): string {
  if (amount === null || amount === undefined) return 'N/A';
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(1)}M`;
  if (amount >= 1_000) return `$${Math.round(amount / 1_000)}K`;
  return `$${amount.toLocaleString()}`;
}

export function normalizeToCard(c: Record<string, unknown>): Record<string, unknown> {
  const meta = asRecord(c.metadata);
  const ranking = firstDefined(num(c.global_rank), num(meta.ranking_us_news), num(meta.qs_rank));
  const city = str(c.city) ?? str(meta.city);
  const state = str(meta.state_region) ?? str(meta.state);
  const rawCountryCode = str(c.country_code) ?? str(meta.country_code) ?? null;
  const countryCode = normalizeCountryCode(rawCountryCode ?? str(meta.country) ?? '');
  const country = formatCountryName(rawCountryCode ?? str(meta.country));
  const location = [city, state, country].filter(Boolean).join(', ');
  debugCanonical('card_normalization', {
    institution_id: c.id ?? null,
    country_code: countryCode,
    country_display: country,
    admissions_present: num(c.acceptance_rate) != null || num(c.sat_50) != null || num(c.act_50) != null,
    financials_present: num(c.tuition_international) != null || num(c.cost_of_attendance) != null,
    completeness_score: num(c.completeness_score),
  });

  return {
    id: c.id,
    name: str(c.canonical_name) ?? str(meta.name) ?? 'Unknown',
    city,
    state,
    location,
    country,
    countryCode: countryCode ?? undefined,
    type: str(meta.institution_type) ?? 'Unknown',
    popularity_score: num(c.popularity_score) ?? 0,
    global_rank: num(c.global_rank),
    ranking,
    acceptance_rate: num(c.acceptance_rate),
    acceptanceRate: num(c.acceptance_rate),
    tuition_cost: num(c.cost_of_attendance),
    tuitionCost: num(c.cost_of_attendance),
    enrollment: firstDefined(num(meta.total_enrollment), num(meta.enrollment)),
    description: str(c.description) ?? str(meta.description),
    programs: Array.isArray(meta.programs) ? meta.programs : [],
    majorCategories: Array.isArray(meta.major_categories) ? meta.major_categories : [],
    majors: Array.isArray(meta.major_categories) ? meta.major_categories : [],
    academicStrengths: Array.isArray(meta.academic_strengths) ? meta.academic_strengths : [],
    testScores: (num(c.sat_50) != null || num(c.act_50) != null)
      ? {
          sat25: null,
          sat75: null,
          sat50: num(c.sat_50),
          act25: null,
          act75: null,
          act50: num(c.act_50),
        }
      : null,
    sat_median: num(c.sat_50),
    act_median: num(c.act_50),
    median_start_salary: num(c.median_start_salary),
    graduation_rate_4yr: num(c.graduation_rate_4yr),
    graduation_rate_6yr: num(c.graduation_rate_6yr),
    employment_rate: num(c.employment_rate),
    test_optional: bool(c.test_optional),
    need_blind_flag: bool(c.need_blind_flag),
    merit_scholarship_flag: bool(c.merit_scholarship_flag),
    international_aid_available: bool(c.international_aid_available) ?? false,
    completeness_score: num(c.completeness_score) ?? 0,
    freshness_score: num(c.freshness_score) ?? 0,
    data_quality_score: num(c.data_quality_score) ?? 0,
    official_website: str(c.website),
    logo_url: str(c.logo_url),
  };
}

export function normalizeToDetail(input: CollegeRecord): Record<string, unknown> {
  if ('institution' in input) {
    const i = asRecord(input.institution);
    const admissions = asRecord(input.admissions);
    const financials = asRecord(input.financials);
    const outcomes = asRecord(input.outcomes);
    const demographics = asRecord(input.demographics);
    const campusLife = asRecord(input.campus_life);
    const requirements = Array.isArray(input.requirements) ? input.requirements : [];
    const rankings = Array.isArray(input.rankings) ? input.rankings : [];
    const programs = Array.isArray(input.programs) ? input.programs : [];
    const meta = asRecord(i.metadata);

    const countryCode = normalizeCountryCode(str(i.country_code) ?? str(meta.country_code) ?? str(meta.country));
    const countryName = formatCountryName(str(i.country_code) ?? str(meta.country));
    return {
      id: i.id,
      name: str(i.canonical_name),
      city: str(i.city),
      state: str(i.state_region),
      country: countryName,
      country_code: countryCode,
      countryCode: countryCode,
      location: [str(i.city), str(i.state_region), countryName].filter(Boolean).join(', '),
      official_website: str(i.website) ?? '',
      logo_url: str(i.logo_url),
      type: str(i.institution_type),
      description: str(meta.description),
      ranking: firstDefined(num(rankings[0]?.national_rank), num(rankings[0]?.global_rank)),
      acceptance_rate: num(admissions.acceptance_rate),
      acceptanceRate: num(admissions.acceptance_rate),
      tuition_cost: firstDefined(num(financials.cost_of_attendance), num(financials.tuition_international)),
      studentStats: {
        sat25: num(admissions.sat_25),
        sat50: num(admissions.sat_50),
        sat75: num(admissions.sat_75),
        act25: num(admissions.act_25),
        act50: num(admissions.act_50),
        act75: num(admissions.act_75),
        gpa25: null,
        gpa50: null,
        gpa75: null,
      },
      admissionsData: {
        acceptanceRate: num(admissions.acceptance_rate),
        testOptionalFlag: bool(admissions.test_optional) ? 1 : 0,
        applicationVolume: num(admissions.application_volume),
        admitVolume: num(admissions.admit_volume),
        enrollmentVolume: num(admissions.enrollment_volume),
        // Provenance (docs/data_provenance_design.md, migration 130) - optional
        // since existing rows default to 'unknown' until a backfill pass runs.
        verificationStatus: str(admissions.verification_status) as VerificationStatus | null,
        lastVerifiedAt: str(admissions.last_verified_at),
      },
      financialData: {
        tuitionInState: num(financials.tuition_in_state),
        tuitionOutState: num(financials.tuition_out_state),
        tuitionInternational: num(financials.tuition_international),
        costOfAttendance: num(financials.cost_of_attendance),
        avgFinancialAid: num(financials.avg_financial_aid),
        avgDebt: num(financials.avg_debt),
        medianDebt: null,
        percentReceivingAid: num(financials.percent_receiving_aid),
        netPriceLowIncome: num(financials.net_price_low_income),
        netPriceMidIncome: num(financials.net_price_mid_income),
        netPriceHighIncome: num(financials.net_price_high_income),
        // Provenance (docs/data_provenance_design.md, migration 130).
        verificationStatus: str(financials.verification_status) as VerificationStatus | null,
        lastVerifiedAt: str(financials.last_verified_at),
      },
      academicOutcomes: {
        graduationRate4yr: num(outcomes.graduation_rate_4yr),
        graduationRate6yr: num(outcomes.graduation_rate_6yr),
        retentionRate: num(outcomes.retention_rate),
        employmentRate: num(outcomes.employment_rate),
        medianStartSalary: num(outcomes.median_start_salary),
        medianSalary6yr: num(outcomes.median_start_salary),
        medianMidCareerSalary: num(outcomes.median_mid_career_salary),
        medianSalary10yr: num(outcomes.median_mid_career_salary),
        gradSchoolRate: num(outcomes.grad_school_rate),
      },
      demographics: {
        percentInternational: num(demographics.percent_international),
        genderRatio: str(demographics.gender_ratio),
        ethnicDistribution: asRecord(demographics.ethnic_distribution),
        percentFirstGen: num(demographics.percent_first_gen),
      },
      campusLife: {
        housingGuarantee: textBool(campusLife.housing_guarantee),
        campusSafetyScore: num(campusLife.campus_safety_score),
        athleticsDivision: str(campusLife.athletics_division),
        clubCount: num(campusLife.club_count),
      },
      rankings: rankings.map((r) => ({
        year: num((r as Record<string, unknown>).ranking_year) ?? null,
        rankingBody: str((r as Record<string, unknown>).ranking_body),
        nationalRank: num((r as Record<string, unknown>).national_rank),
        globalRank: num((r as Record<string, unknown>).global_rank),
        subjectRank: num((r as Record<string, unknown>).subject_rank),
      })),
      programs: programs.map((p) => ({
        programName: str((p as Record<string, unknown>).program_name),
        degreeType: str((p as Record<string, unknown>).degree_type),
        fieldCategory: str((p as Record<string, unknown>).field_category),
        enrollment: num((p as Record<string, unknown>).enrollment),
      })),
      requirements: requirements,
      deadlines: input.deadlines,
      deadlineTemplates: buildDeadlineTemplates(input.deadlines),
      completeness: input.completeness,
      quality_scores: input.quality_scores,
      data_quality_score: num((input.quality_scores as Record<string, unknown>)?.final_quality_score),
      freshness_score: num((input.quality_scores as Record<string, unknown>)?.freshness_score),
      completeness_score: num((input.completeness as Record<string, unknown>)?.overall_score),
      comprehensiveData: {
        stateRegion: str(i.state_region),
        city: str(i.city),
        institutionType: str(i.institution_type),
        religiousAffiliation: str(meta.religious_affiliation),
        foundingYear: num(i.established_year),
        totalEnrollment: num(meta.total_enrollment),
        websiteUrl: str(i.website),
      },
      data_source: 'canonical',
      data_source_url: null,
      last_updated_at: str(i.updated_at),
      updated_at: str(i.updated_at),
      graduationRates: {
        fourYear: num(outcomes.graduation_rate_4yr),
        sixYear: num(outcomes.graduation_rate_6yr),
        retentionRate: num(outcomes.retention_rate),
      },
      testScores: {
        satRange: num(admissions.sat_25) != null && num(admissions.sat_75) != null
          ? { percentile25: num(admissions.sat_25) as number, percentile75: num(admissions.sat_75) as number }
          : undefined,
        actRange: num(admissions.act_25) != null && num(admissions.act_75) != null
          ? { percentile25: num(admissions.act_25) as number, percentile75: num(admissions.act_75) as number }
          : undefined,
      },
    };
  }

  // Legacy fallback
  const c = input as unknown as Record<string, unknown>;
  const location = [c.city, c.state, c.country].filter(Boolean).join(', ');
  return {
    ...c,
    location,
    official_website: firstDefined(c.official_website as string, c.website_url as string, c.website as string) ?? '',
  };
}
