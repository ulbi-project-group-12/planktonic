import { describe, expect, it } from 'vitest';
import { AdminStatsResponseSchema, AdminUsersQuerySchema } from './admin-overview.js';

const accepts = (query: Record<string, unknown>) => AdminUsersQuerySchema.safeParse(query).success;

describe('AdminUsersQuerySchema', () => {
  it('applies the defaults to an empty query and drops unknown keys', () => {
    expect(AdminUsersQuerySchema.parse({ _: '1' })).toEqual({
      sort: 'newest',
      offset: 0,
      limit: 50,
    });
  });

  it('turns the strings of a query into values and trims the search text', () => {
    expect(
      AdminUsersQuerySchema.parse({
        q: '  Ada ',
        status: 'deactivated',
        emailVerified: 'false',
        twoFactor: 'true',
        sort: 'lastActive',
        offset: '10000',
        limit: '100',
      }),
    ).toEqual({
      q: 'Ada',
      status: 'deactivated',
      emailVerified: false,
      twoFactor: true,
      sort: 'lastActive',
      offset: 10_000,
      limit: 100,
    });
  });

  it('keeps the search text between 2 and 100 characters after trimming', () => {
    expect(accepts({ q: 'ab' })).toBe(true);
    expect(accepts({ q: 'a'.repeat(100) })).toBe(true);
    expect(accepts({ q: ' a ' })).toBe(false);
    expect(accepts({ q: '' })).toBe(false);
    expect(accepts({ q: 'a'.repeat(101) })).toBe(false);
  });

  it.each([
    { q: 'a\u0000b' },
    { q: ['ab', 'cd'] },
    { status: 'gone' },
    { emailVerified: 'yes' },
    { twoFactor: '1' },
    { sort: 'email' },
    { offset: '-1' },
    { offset: '10001' },
    { offset: '1e3' },
    { limit: '0' },
    { limit: '101' },
    { limit: '1.5' },
    { limit: '9'.repeat(400) },
  ])('refuses %o', (query) => {
    expect(accepts(query)).toBe(false);
  });
});

describe('AdminStatsResponseSchema', () => {
  const stats = {
    workspaces: { total: 1 },
    users: { total: 2, active7d: 1, active30d: 2, deactivated: 0, unverifiedEmail: 0 },
    messages: { last24h: 3 },
    files: { readyBytes: '9007199254740993' },
    generatedAt: '2026-12-21T10:00:00.000Z',
  };

  it('keeps a file total above 2^53 exact, as a string of digits', () => {
    expect(AdminStatsResponseSchema.parse(stats).files.readyBytes).toBe('9007199254740993');
    expect(AdminStatsResponseSchema.safeParse({ ...stats, files: { readyBytes: 5 } }).success).toBe(
      false,
    );
  });
});
