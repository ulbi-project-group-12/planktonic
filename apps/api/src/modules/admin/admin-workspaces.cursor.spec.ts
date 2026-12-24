import { AdminWorkspacesQuerySchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { type CursorPosition, decodeCursor, encodeCursor } from './admin-workspaces.cursor.js';

const id = '01936b2e-0000-7000-8000-000000000001';
const raw = (value: unknown) =>
  `w.${Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')}`;

describe('the admin workspaces cursor', () => {
  it.each<CursorPosition>([
    { sort: 'newest', id },
    { sort: 'name', value: 'жёлтый дом % _', id },
    { sort: 'members', value: 3, id },
    { sort: 'storage', value: '9007199254740993', id },
  ])('comes back as it was made: $sort', (position) => {
    expect(decodeCursor(encodeCursor(position), position.sort)).toEqual(position);
  });

  it('holds the longest name within the query limit', () => {
    const cursor = encodeCursor({ sort: 'name', value: '\u0001'.repeat(100), id });

    expect(AdminWorkspacesQuerySchema.safeParse({ cursor }).success).toBe(true);
  });

  it.each([
    ['another sort', encodeCursor({ sort: 'members', value: 3, id }), 'storage'],
    ['not JSON', raw('{'), 'newest'],
    ['not an object', raw('null'), 'newest'],
    ['no id', raw({ sort: 'newest' }), 'newest'],
    ['a bad id', raw({ sort: 'newest', id: 'x' }), 'newest'],
    ['a null character', raw({ sort: 'name', value: 'a\u0000', id }), 'name'],
    ['a count out of range', raw({ sort: 'members', value: 2 ** 31, id }), 'members'],
    ['bytes that are no number', raw({ sort: 'storage', value: '1e3', id }), 'storage'],
  ] as const)('refuses %s', (_, cursor, sort) => {
    expect(decodeCursor(cursor, sort)).toBeNull();
  });
});
