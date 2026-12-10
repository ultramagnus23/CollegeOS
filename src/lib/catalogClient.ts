/**
 * src/lib/catalogClient.ts
 *
 * A tiny stand-in for the slice of the supabase-js query builder that
 * collegeService.ts uses (schema('canonical').from(...).select/eq/in/gte/lte/
 * ilike/order/range/limit/maybeSingle, and .rpc(...)). Instead of calling
 * Supabase's PostgREST, it sends the query to the backend's read-only
 * POST /api/catalog/batch, so the database can live on any Postgres host.
 *
 * Every query started in the same tick is sent in ONE request (the detail page
 * fires 12 section queries at once), which keeps request counts low on the
 * backend's rate limiter and on a cold Render instance.
 *
 * Enabled with VITE_CATALOG_SOURCE=api. Default stays Supabase.
 */

const API_BASE_URL = (
  import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api'
).replace(/\/+$/, '');

const MAX_BATCH = 16;

type Scalar = string | number | boolean | null;

interface FilterSpec { column: string; op: 'eq' | 'gte' | 'lte' | 'ilike' | 'in'; value: Scalar | Scalar[] }
interface OrderSpec { column: string; ascending?: boolean; nullsFirst?: boolean }

type QuerySpec =
  | {
      kind: 'select';
      table: string;
      columns: string[];
      filters: FilterSpec[];
      order: OrderSpec[];
      limit?: number;
      offset?: number;
      count?: boolean;
      single?: boolean;
    }
  | { kind: 'rpc'; fn: string; args: Record<string, unknown> };

export class CatalogError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
  }
}

export interface CatalogResponse<T = any> {
  data: T;
  error: CatalogError | null;
  count: number | null;
}

interface Pending {
  spec: QuerySpec;
  resolve: (value: CatalogResponse) => void;
}

let queue: Pending[] = [];
let flushScheduled = false;

async function sendBatch(batch: Pending[]) {
  try {
    const res = await fetch(`${API_BASE_URL}/catalog/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries: batch.map((p) => p.spec) }),
    });
    if (!res.ok) {
      const error = new CatalogError(`Catalog request failed (${res.status})`, `HTTP_${res.status}`);
      batch.forEach((p) => p.resolve({ data: null, error, count: null }));
      return;
    }
    const body = (await res.json()) as { results?: Array<{ data: unknown; count: number | null; error?: { message: string; code?: string } }> };
    const results = body.results ?? [];
    batch.forEach((p, i) => {
      const r = results[i];
      if (!r) {
        p.resolve({ data: null, error: new CatalogError('Missing catalog result'), count: null });
      } else if (r.error) {
        p.resolve({ data: null, error: new CatalogError(r.error.message, r.error.code), count: null });
      } else {
        p.resolve({ data: r.data, error: null, count: r.count ?? null });
      }
    });
  } catch (err) {
    const error = new CatalogError(err instanceof Error ? err.message : 'Network error', 'NETWORK');
    batch.forEach((p) => p.resolve({ data: null, error, count: null }));
  }
}

function flush() {
  flushScheduled = false;
  const items = queue;
  queue = [];
  for (let i = 0; i < items.length; i += MAX_BATCH) {
    void sendBatch(items.slice(i, i + MAX_BATCH));
  }
}

function enqueue(spec: QuerySpec): Promise<CatalogResponse> {
  return new Promise((resolve) => {
    queue.push({ spec, resolve });
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flush);
    }
  });
}

function parseColumns(columns: string): string[] {
  return columns.split(',').map((c) => c.trim()).filter(Boolean);
}

export class CatalogQueryBuilder implements PromiseLike<CatalogResponse> {
  private spec: Extract<QuerySpec, { kind: 'select' }>;

  constructor(table: string) {
    this.spec = { kind: 'select', table, columns: [], filters: [], order: [] };
  }

  select(columns: string, options?: { count?: 'exact' | 'estimated' | 'planned' }): this {
    this.spec.columns = parseColumns(columns);
    if (options?.count) this.spec.count = true;
    return this;
  }

  eq(column: string, value: Scalar): this { this.spec.filters.push({ column, op: 'eq', value }); return this; }
  gte(column: string, value: Scalar): this { this.spec.filters.push({ column, op: 'gte', value }); return this; }
  lte(column: string, value: Scalar): this { this.spec.filters.push({ column, op: 'lte', value }); return this; }
  ilike(column: string, value: string): this { this.spec.filters.push({ column, op: 'ilike', value }); return this; }
  in(column: string, values: Scalar[]): this { this.spec.filters.push({ column, op: 'in', value: values }); return this; }

  order(column: string, options: { ascending?: boolean; nullsFirst?: boolean } = {}): this {
    this.spec.order.push({ column, ascending: options.ascending ?? true, nullsFirst: options.nullsFirst });
    return this;
  }

  range(from: number, to: number): this {
    this.spec.offset = from;
    this.spec.limit = to - from + 1;
    return this;
  }

  limit(n: number): this {
    this.spec.limit = n;
    return this;
  }

  maybeSingle(): this {
    this.spec.single = true;
    this.spec.limit = 1;
    return this;
  }

  then<TResult1 = CatalogResponse, TResult2 = never>(
    onfulfilled?: ((value: CatalogResponse) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return enqueue({ ...this.spec }).then(onfulfilled, onrejected);
  }
}

export interface CatalogSchema {
  from(table: string): CatalogQueryBuilder;
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<CatalogResponse>;
}

export interface CatalogClient {
  schema(name: 'canonical'): CatalogSchema;
}

export const catalogClient: CatalogClient = {
  schema(name) {
    if (name !== 'canonical') throw new CatalogError(`Unsupported schema: ${name}`);
    return {
      from: (table: string) => new CatalogQueryBuilder(table),
      rpc: (fn: string, args: Record<string, unknown> = {}) => enqueue({ kind: 'rpc', fn, args }),
    };
  },
};

export const CATALOG_SOURCE: 'api' | 'supabase' =
  import.meta.env.VITE_CATALOG_SOURCE === 'api' ? 'api' : 'supabase';
