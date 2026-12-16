const tls = require('tls');
const { _internal } = require('../../src/config/database');

const { isSupabaseHost, trustSupabaseCa } = _internal;

describe('Supabase CA trust', () => {
  afterEach(() => jest.restoreAllMocks());

  it('matches Supabase hosts only', () => {
    expect(isSupabaseHost('db.abc.supabase.co')).toBe(true);
    expect(isSupabaseHost('aws-0-ap-south-1.pooler.supabase.com')).toBe(true);
    expect(isSupabaseHost('evil-supabase.co.example.com')).toBe(false);
    expect(isSupabaseHost('ep-x.aws.neon.tech')).toBe(false);
  });

  it('adds the bundled CA to the default store for a Supabase URL', () => {
    const spy = jest.spyOn(tls, 'setDefaultCACertificates').mockImplementation(() => {});
    expect(trustSupabaseCa('postgresql://u:p@db.abc.supabase.co:5432/postgres?sslmode=require')).toBe(true);
    const certs = spy.mock.calls[0][0];
    expect(certs.length).toBeGreaterThan(1);
    expect(certs[certs.length - 1]).toContain('BEGIN CERTIFICATE');
  });

  it('leaves the trust store alone for other hosts', () => {
    const spy = jest.spyOn(tls, 'setDefaultCACertificates').mockImplementation(() => {});
    expect(trustSupabaseCa('postgresql://u:p@ep-x.aws.neon.tech/neondb?sslmode=require')).toBe(false);
    expect(trustSupabaseCa('not a url')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});
