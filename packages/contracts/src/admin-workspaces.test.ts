import { describe, expect, it } from 'vitest';
import { AdminWorkspacesQuerySchema } from './admin-workspaces.js';

const accepts = (query: Record<string, unknown>) =>
  AdminWorkspacesQuerySchema.safeParse(query).success;

const CURSOR = 'w.WyJuZXdlc3QiXQ';

describe('AdminWorkspacesQuerySchema', () => {
  it('applies the defaults to an empty query and drops unknown keys', () => {
    expect(AdminWorkspacesQuerySchema.parse({ _: '1' })).toEqual({ sort: 'newest', limit: 50 });
  });

  it('turns the strings of a query into values and trims the search text', () => {
    expect(
      AdminWorkspacesQuerySchema.parse({
        q: '  Acme ',
        createdFrom: '2026-12-01T00:00:00Z',
        createdTo: '2026-12-02T00:00:00+03:00',
        sort: 'storage',
        cursor: CURSOR,
        limit: '100',
      }),
    ).toEqual({
      q: 'Acme',
      createdFrom: '2026-12-01T00:00:00Z',
      createdTo: '2026-12-02T00:00:00+03:00',
      sort: 'storage',
      cursor: CURSOR,
      limit: 100,
    });
  });

  it.each([
    { q: 'a' },
    { q: 'a'.repeat(101) },
    { q: 'a\u0000b' },
    { sort: 'projects' },
    { cursor: 'abc' },
    { cursor: '01936b2e-0000-7000-8000-000000000001' },
    { cursor: `w.${'a'.repeat(2047)}` },
    { limit: '0' },
    { limit: '101' },
    { createdFrom: 'yesterday' },
    { createdFrom: '2026-12-02T00:00:00Z', createdTo: '2026-12-02T00:00:00Z' },
  ])('refuses %o', (query) => {
    expect(accepts(query)).toBe(false);
  });
});
