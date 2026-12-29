import { AdminWorkspacesQuerySchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import { type CursorPosition, decodeCursor, encodeCursor } from './admin-workspaces.cursor.js';

const id = '01936b2e-0000-7000-8000-000000000001';
const SECRET = 'unit-test-secret-of-at-least-32-characters';

describe('the admin workspaces cursor', () => {
  it.each<CursorPosition>([
    { sort: 'newest', id },
    { sort: 'name', value: 'жёлтый дом % _', id },
    { sort: 'members', value: 3, id },
    { sort: 'storage', value: '9007199254740993', id },
  ])('comes back as it was made: $sort', (position) => {
    expect(decodeCursor(encodeCursor(position, SECRET), position.sort, SECRET)).toEqual(position);
  });

  it('shows neither the name nor, roughly, its length', () => {
    const cursor = encodeCursor({ sort: 'name', value: 'secret plan', id }, SECRET);
    const bytes = Buffer.from(cursor, 'base64url');

    for (const text of [cursor, bytes.toString('utf8'), bytes.toString('latin1')]) {
      expect(text).not.toContain('secret plan');
      expect(text).not.toContain(id);
    }
    expect(encodeCursor({ sort: 'name', value: 'a', id }, SECRET)).toHaveLength(cursor.length);
  });

  it('holds the longest name within the query limit', () => {
    const cursor = encodeCursor({ sort: 'name', value: '\u0001'.repeat(100), id }, SECRET);

    expect(AdminWorkspacesQuerySchema.safeParse({ cursor }).success).toBe(true);
  });

  const made = encodeCursor({ sort: 'members', value: 3, id }, SECRET);
  const changed = `${made.slice(0, 40)}${made[40] === 'A' ? 'B' : 'A'}${made.slice(41)}`;

  it('refuses a changed one that would still read as the same position', () => {
    const bytes = Buffer.from(made, 'base64url');
    // The last byte is padding: a space becomes a tab, which JSON.parse ignores just the same.
    bytes[bytes.length - 1]! ^= 0x20 ^ 0x09;

    expect(decodeCursor(bytes.toString('base64url'), 'members', SECRET)).toBeNull();
  });

  it.each([
    ['another sort', made, 'storage', SECRET],
    ['a changed character', changed, 'members', SECRET],
    ['a cut one', made.slice(0, 30), 'members', SECRET],
    ['another secret', made, 'members', `${SECRET}!`],
    ['a readable one', Buffer.from('{"sort":"newest"}').toString('base64url'), 'newest', SECRET],
    ['no id', encodeCursor({ sort: 'newest' } as CursorPosition, SECRET), 'newest', SECRET],
    [
      'a null character',
      encodeCursor({ sort: 'name', value: 'a\u0000', id }, SECRET),
      'name',
      SECRET,
    ],
    [
      'a count out of range',
      encodeCursor({ sort: 'members', value: 2 ** 31, id }, SECRET),
      'members',
      SECRET,
    ],
  ] as const)('refuses %s', (_, cursor, sort, secret) => {
    expect(decodeCursor(cursor, sort, secret)).toBeNull();
  });
});
