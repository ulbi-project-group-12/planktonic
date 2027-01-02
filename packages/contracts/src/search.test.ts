import { describe, expect, it } from 'vitest';
import {
  encodeSearchCursor,
  SEARCH_PAGE_DEFAULT_LIMIT,
  SEARCH_PAGE_LIMIT,
  SEARCH_QUERY_MAX_LENGTH,
  SearchCursor,
  SearchMessageHitSchema,
  SearchMessagesQuerySchema,
  SearchMessagesResponseSchema,
} from './search.js';

const id = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

describe('SearchMessagesQuerySchema', () => {
  it('trims the query and applies the default page size', () => {
    expect(SearchMessagesQuerySchema.parse({ q: '  деплой  ' })).toEqual({
      q: 'деплой',
      limit: SEARCH_PAGE_DEFAULT_LIMIT,
    });
  });

  it.each([
    '"exact phrase" or -word',
    "'; DROP TABLE messages; --",
    '(&|!:*<->)',
    '\\',
    'и the',
    '🙂',
  ])('accepts any text as a query: %s', (q) => {
    expect(SearchMessagesQuerySchema.safeParse({ q }).success).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'a'.repeat(SEARCH_QUERY_MAX_LENGTH + 1)],
    ['with a NUL', 'a\u0000b'],
  ])('rejects a %s query', (_, q) => {
    expect(SearchMessagesQuerySchema.safeParse({ q }).success).toBe(false);
  });

  it('rejects a missing or repeated q', () => {
    expect(SearchMessagesQuerySchema.safeParse({}).success).toBe(false);
    expect(SearchMessagesQuerySchema.safeParse({ q: ['a', 'b'] }).success).toBe(false);
  });

  it('parses limit from its string form within bounds', () => {
    expect(SearchMessagesQuerySchema.parse({ q: 'a', limit: '5' }).limit).toBe(5);
    expect(
      SearchMessagesQuerySchema.parse({ q: 'a', limit: String(SEARCH_PAGE_LIMIT) }).limit,
    ).toBe(SEARCH_PAGE_LIMIT);
    for (const limit of ['0', '-1', '1e1', ' 5', String(SEARCH_PAGE_LIMIT + 1)]) {
      expect(SearchMessagesQuerySchema.safeParse({ q: 'a', limit }).success).toBe(false);
    }
  });

  it('takes the filters and makes a single channel id a list', () => {
    const projectId = id;
    expect(
      SearchMessagesQuerySchema.parse({
        q: 'a',
        projectId,
        channelIds: id,
        authorId: id,
        from: '2026-03-01T00:00:00+03:00',
        to: '2026-03-06T00:00:00+03:00',
      }),
    ).toMatchObject({
      projectId,
      channelIds: [id],
      authorId: id,
      from: '2026-03-01T00:00:00+03:00',
      to: '2026-03-06T00:00:00+03:00',
    });
    expect(SearchMessagesQuerySchema.parse({ q: 'a', channelIds: [id, id] }).channelIds).toEqual([
      id,
      id,
    ]);
  });

  it.each([
    ['a malformed project id', { projectId: 'web' }],
    ['a malformed channel id', { channelIds: ['nope'] }],
    ['too many channels', { channelIds: Array.from({ length: 51 }, () => id) }],
    ['a malformed author id', { authorId: '1' }],
    ['a date without time', { from: '2026-03-01' }],
    ['an empty interval', { from: '2026-03-06T00:00:00Z', to: '2026-03-06T00:00:00Z' }],
    ['a reversed interval', { from: '2026-03-06T00:00:00Z', to: '2026-03-01T00:00:00Z' }],
  ])('rejects %s', (_, filters) => {
    expect(SearchMessagesQuerySchema.safeParse({ q: 'a', ...filters }).success).toBe(false);
  });

  it('takes replies as true or false, and nothing else (UL-916)', () => {
    expect(SearchMessagesQuerySchema.parse({ q: 'a', replies: 'true' }).replies).toBe(true);
    expect(SearchMessagesQuerySchema.parse({ q: 'a', replies: 'false' }).replies).toBe(false);
    expect(SearchMessagesQuerySchema.parse({ q: 'a' }).replies).toBeUndefined();
    for (const replies of ['maybe', '1', '', ['true', 'true']]) {
      expect(SearchMessagesQuerySchema.safeParse({ q: 'a', replies }).success).toBe(false);
    }
  });

  it('drops unknown keys', () => {
    expect(SearchMessagesQuerySchema.parse({ q: 'a', _: '1' })).not.toHaveProperty('_');
  });
});

describe('SearchCursor', () => {
  it.each([0.1, 0, 1.5e-7, 12, 0.06079271])('round-trips rank %s in both modes', (rank) => {
    expect(SearchCursor.parse(encodeSearchCursor('fts', rank, id))).toEqual({
      mode: 'fts',
      rank,
      id,
    });
    expect(SearchCursor.parse(encodeSearchCursor('trigram', rank, id))).toEqual({
      mode: 'trigram',
      rank,
      id,
    });
  });

  it('lowercases the id it encodes and marks the trigram mode', () => {
    expect(encodeSearchCursor('fts', 1, id.toUpperCase())).toBe(`1~${id}`);
    expect(encodeSearchCursor('trigram', 0.5, id)).toBe(`t:0.5~${id}`);
  });

  it.each([
    'garbage',
    `-1~${id}`,
    `NaN~${id}`,
    `Infinity~${id}`,
    `0.1~not-a-uuid`,
    `0.1~${id}~x`,
    `0.1~${id.toUpperCase()}`,
    `1e999~${id}`,
    `x:0.5~${id}`,
    `t0.5~${id}`,
    `4e38~${id}`,
    `t:1e-60~${id}`,
    `${'9'.repeat(40)}~${id}`,
  ])('rejects %s', (cursor) => {
    expect(SearchCursor.safeParse(cursor).success).toBe(false);
  });
});

describe('SearchMessagesResponseSchema', () => {
  const hit = {
    id,
    seq: '42',
    threadRootId: null,
    channel: { id, name: 'general', type: 'PUBLIC', projectKey: 'WEB' },
    author: { id, name: 'Ann' },
    createdAt: '2026-12-10T10:00:00.000Z',
    editedAt: null,
    text: 'deploy at noon',
    fragments: [
      { text: 'deploy', match: true },
      { text: ' at noon', match: false },
    ],
  };

  it('accepts a page of hits and a cursor or null', () => {
    expect(
      SearchMessagesResponseSchema.safeParse({ items: [hit], nextCursor: null, approximate: false })
        .success,
    ).toBe(true);
    expect(
      SearchMessagesResponseSchema.safeParse({
        items: [],
        nextCursor: encodeSearchCursor('trigram', 1, id),
        approximate: true,
      }).success,
    ).toBe(true);
  });

  it('allows a channel without name or project (DM) and requires seq as a string', () => {
    const dm = { ...hit, channel: { id, name: null, type: 'DM', projectKey: null } };
    expect(SearchMessageHitSchema.safeParse(dm).success).toBe(true);
    expect(SearchMessageHitSchema.safeParse({ ...hit, seq: 42 }).success).toBe(false);
  });

  it('takes a reply with a null seq and the root of its thread (UL-916)', () => {
    const reply = { ...hit, seq: null, threadRootId: id };
    expect(SearchMessageHitSchema.safeParse(reply).success).toBe(true);
    expect(SearchMessageHitSchema.safeParse({ ...hit, seq: undefined }).success).toBe(false);
    expect(SearchMessageHitSchema.safeParse({ ...hit, threadRootId: undefined }).success).toBe(
      false,
    );
  });

  it('requires the fragments of the text, each with its match flag', () => {
    const withoutFragments = { ...hit, fragments: undefined };
    expect(
      SearchMessagesResponseSchema.safeParse({
        items: [withoutFragments],
        nextCursor: null,
        approximate: false,
      }).success,
    ).toBe(false);
    expect(
      SearchMessagesResponseSchema.safeParse({
        items: [{ ...hit, fragments: [{ text: 'deploy' }] }],
        nextCursor: null,
        approximate: false,
      }).success,
    ).toBe(false);
  });
});
