import { describe, expect, it } from 'vitest';
import {
  ListSavedMessagesQuery,
  parseSavedCursor,
  SAVED_MESSAGES_PAGE_LIMIT,
  savedCursor,
} from './saved.js';

const MESSAGE = '0193b3a0-7c1e-7000-8000-000000000001';

describe('saved messages (UL-250)', () => {
  it('defaults the page size and caps it', () => {
    expect(ListSavedMessagesQuery.parse({})).toEqual({ limit: SAVED_MESSAGES_PAGE_LIMIT });
    expect(ListSavedMessagesQuery.parse({ limit: '10' })).toEqual({ limit: 10 });
    expect(ListSavedMessagesQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(ListSavedMessagesQuery.safeParse({ limit: '51' }).success).toBe(false);
  });

  it('round-trips the cursor and refuses anything else', () => {
    const cursor = savedCursor('2026-12-10T10:00:00.123Z', MESSAGE);
    expect(ListSavedMessagesQuery.parse({ cursor }).cursor).toBe(cursor);
    expect(parseSavedCursor(cursor)).toEqual({
      savedAt: new Date('2026-12-10T10:00:00.123Z'),
      messageId: MESSAGE,
    });
    expect(ListSavedMessagesQuery.safeParse({ cursor: 'yesterday' }).success).toBe(false);
    expect(ListSavedMessagesQuery.safeParse({ cursor: `x_${MESSAGE}` }).success).toBe(false);
    // The right shape, but no such date.
    expect(
      ListSavedMessagesQuery.safeParse({ cursor: `2026-13-45T99:99:99Z_${MESSAGE}` }).success,
    ).toBe(false);
  });
});
