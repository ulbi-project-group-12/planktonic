import { describe, expect, it } from 'vitest';
import {
  AdminTransferWorkspaceRequestSchema,
  AdminWorkspacesQuerySchema,
} from './admin-workspaces.js';

const accepts = (query: Record<string, unknown>) =>
  AdminWorkspacesQuerySchema.safeParse(query).success;

const CURSOR = 'AbC_-019';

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

  it('takes a bound of the period to the millisecond', () => {
    expect(
      accepts({ createdFrom: '2026-12-02T00:00:00.001Z', createdTo: '2026-12-02T00:00:00.002Z' }),
    ).toBe(true);
  });

  it.each([
    { q: 'a' },
    { q: 'a'.repeat(101) },
    { q: 'a\u0000b' },
    { sort: 'projects' },
    { cursor: 'a.b' },
    { cursor: 'a'.repeat(2049) },
    { createdFrom: '2026-12-02T00:00:00.0001Z' },
    { createdTo: '2026-12-02T00:00:00.0000+03:00' },
    { limit: '0' },
    { limit: '101' },
    { createdFrom: 'yesterday' },
    { createdFrom: '2026-12-02T00:00:00Z', createdTo: '2026-12-02T00:00:00Z' },
  ])('refuses %o', (query) => {
    expect(accepts(query)).toBe(false);
  });
});

describe('AdminTransferWorkspaceRequestSchema', () => {
  const userId = '01936b2e-0000-7000-8000-000000000001';

  it('takes a member and a trimmed reason', () => {
    expect(
      AdminTransferWorkspaceRequestSchema.parse({ userId, reason: ' owner is blocked ' }),
    ).toEqual({ userId, reason: 'owner is blocked' });
  });

  it.each([
    ['no reason', { userId }],
    ['a blank reason', { userId, reason: '   ' }],
    ['no user', { reason: 'owner is blocked' }],
    ['an id that is not a UUID', { userId: 'ada', reason: 'owner is blocked' }],
  ])('refuses %s', (_name, body) => {
    expect(AdminTransferWorkspaceRequestSchema.safeParse(body).success).toBe(false);
  });
});
