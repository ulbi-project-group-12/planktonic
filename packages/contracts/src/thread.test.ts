import { describe, expect, it } from 'vitest';
import { MessageResponse, ThreadSummarySchema } from './message.js';
import { GetThreadQuery, THREAD_PAGE_LIMIT, ThreadReplyResponse } from './thread.js';

const fields = {
  id: '00000000-0000-7000-8000-000000000003',
  channelId: '00000000-0000-7000-8000-000000000001',
  authorId: '00000000-0000-7000-8000-000000000002',
  clientMsgId: '019a8f00-0000-7000-8000-000000000004',
  body: 'hello',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

describe('ThreadReplyResponse', () => {
  const reply = { ...fields, parentId: '00000000-0000-7000-8000-000000000009', threadSeq: 1 };

  it('accepts a reply with parentId and threadSeq and no channel seq', () => {
    expect(ThreadReplyResponse.safeParse(reply).success).toBe(true);
  });

  it('rejects a reply without parentId or with a non-positive threadSeq', () => {
    expect(ThreadReplyResponse.safeParse({ ...reply, parentId: undefined }).success).toBe(false);
    expect(ThreadReplyResponse.safeParse({ ...reply, threadSeq: 0 }).success).toBe(false);
    expect(ThreadReplyResponse.safeParse({ ...reply, threadSeq: '1' }).success).toBe(false);
  });

  it('is not a channel message: MessageResponse still requires seq', () => {
    expect(MessageResponse.safeParse(reply).success).toBe(false);
  });
});

describe('ThreadSummarySchema', () => {
  const summary = {
    replyCount: 2,
    lastReplyAt: '2026-12-10T10:05:00.000Z',
    recentReplierIds: ['00000000-0000-7000-8000-000000000002'],
  };

  it('rides on a root message as an optional field', () => {
    expect(MessageResponse.safeParse({ ...fields, seq: '1', thread: summary }).success).toBe(true);
    expect(MessageResponse.safeParse({ ...fields, seq: '1' }).success).toBe(true);
  });

  it('needs at least one reply and at most three recent repliers', () => {
    expect(ThreadSummarySchema.safeParse({ ...summary, replyCount: 0 }).success).toBe(false);
    const four = Array.from(
      { length: 4 },
      (_, index) => `00000000-0000-7000-8000-00000000000${String(index)}`,
    );
    expect(ThreadSummarySchema.safeParse({ ...summary, recentReplierIds: four }).success).toBe(
      false,
    );
  });
});

describe('GetThreadQuery', () => {
  it('defaults to the first page of the full size', () => {
    expect(GetThreadQuery.parse({})).toEqual({ afterThreadSeq: 0, limit: THREAD_PAGE_LIMIT });
  });

  it('parses the cursor and the limit from strings', () => {
    expect(GetThreadQuery.parse({ afterThreadSeq: '20', limit: '5' })).toEqual({
      afterThreadSeq: 20,
      limit: 5,
    });
  });

  it.each([
    { afterThreadSeq: '-1' },
    { afterThreadSeq: '1e2' },
    { afterThreadSeq: '01' },
    { afterThreadSeq: '2147483648' },
    { limit: '0' },
    { limit: '101' },
  ])('rejects %j', (query) => {
    expect(GetThreadQuery.safeParse(query).success).toBe(false);
  });
});
