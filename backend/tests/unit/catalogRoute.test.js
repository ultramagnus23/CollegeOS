jest.mock('../../src/config/database', () => ({ getDatabase: jest.fn() }));

const { buildSelect, buildRpc, CatalogQueryError } = require('../../src/routes/catalog')._internal;

describe('catalog route query builder', () => {
  it('builds a parameterised select with filters, order and paging', () => {
    const q = buildSelect({
      table: 'mv_college_cards',
      columns: ['id', 'canonical_name'],
      filters: [
        { column: 'country_code', op: 'eq', value: 'US' },
        { column: 'canonical_name', op: 'ilike', value: "%St. John's%" },
        { column: 'id', op: 'in', value: ['a', 'b'] },
      ],
      order: [{ column: 'canonical_name', ascending: false, nullsFirst: false }],
      limit: 20,
      offset: 40,
      count: true,
    });
    expect(q.sql).toBe(
      'SELECT row_to_json(t) AS r FROM (SELECT "id", "canonical_name" FROM "canonical"."mv_college_cards"' +
        ' WHERE "country_code" = $1 AND "canonical_name" ILIKE $2 AND "id" = ANY($3)' +
        ' ORDER BY "canonical_name" DESC NULLS LAST LIMIT $4 OFFSET $5) t'
    );
    expect(q.params).toEqual(['US', "%St. John's%", ['a', 'b'], 20, 40]);
    expect(q.countSql).toContain('count(*)');
    expect(q.countParams).toEqual(['US', "%St. John's%", ['a', 'b']]);
  });

  it('keeps user text out of the SQL string', () => {
    const q = buildSelect({
      table: 'institutions',
      columns: ['id'],
      filters: [{ column: 'id', op: 'eq', value: "x'; DROP TABLE users; --" }],
    });
    expect(q.sql).not.toContain('DROP');
    expect(q.params[0]).toBe("x'; DROP TABLE users; --");
  });

  it('caps the row limit', () => {
    const q = buildSelect({ table: 'institutions', columns: ['id'], limit: 999999 });
    expect(q.params).toEqual([1000, 0]);
  });

  it.each([
    [{ table: 'users', columns: ['email'] }, 'Unknown table'],
    [{ table: 'institutions', columns: ['id; drop'] }, 'Invalid column'],
    [{ table: 'institutions', columns: [] }, 'Invalid column list'],
    [{ table: 'institutions', columns: ['id'], filters: [{ column: 'id', op: 'neq', value: 1 }] }, 'Invalid filter operator'],
    [{ table: 'institutions', columns: ['id'], order: [{ column: 'id"x' }] }, 'Invalid order column'],
  ])('rejects bad input %#', (spec, message) => {
    expect(() => buildSelect(spec)).toThrow(CatalogQueryError);
    expect(() => buildSelect(spec)).toThrow(message);
  });

  it('builds an allowlisted function call with named params', () => {
    const q = buildRpc({ fn: 'search_institutions', args: { p_q: 'ashoka', p_limit: 5 } });
    expect(q.sql).toBe(
      'SELECT row_to_json(r) AS r FROM (SELECT * FROM "canonical"."search_institutions"("p_q" => $1, "p_limit" => $2) LIMIT 1000) r'
    );
    expect(q.params).toEqual(['ashoka', 5]);
  });

  it('rejects unknown functions and parameters', () => {
    expect(() => buildRpc({ fn: 'pg_sleep', args: {} })).toThrow('Unknown function');
    expect(() => buildRpc({ fn: 'search_institutions', args: { evil: 1 } })).toThrow('Unknown function parameter');
  });
});
