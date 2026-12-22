import { describe, expect, it } from 'vitest';
import {
  HERE_MENTION,
  ListMyMentionsQuerySchema,
  ListMyMentionsResponseSchema,
  MENTION_NEW_EVENT,
  MentionKind,
  MentionNewEvent,
  mentionedUserIds,
  mentionsHere,
  mentionToken,
  MY_MENTIONS_PAGE_DEFAULT_LIMIT,
  myMentionsCursor,
  parseMyMentionsCursor,
} from './index.js';

const ANN = '0190a6f2-7c4e-7a10-8b2a-0123456789ab';
const BOB = '0190a6f2-7c4e-7a10-8b2a-ba9876543210';

describe('mentionToken', () => {
  it('wraps a lower-cased id', () => {
    expect(mentionToken(ANN.toUpperCase())).toBe(`<@${ANN}>`);
  });
});

describe('mentionedUserIds', () => {
  it('reads every token, distinct and lower-cased, in order of first appearance', () => {
    const body = `hi ${mentionToken(BOB)} and <@${ANN.toUpperCase()}>, ${mentionToken(BOB)} again`;
    expect(mentionedUserIds(body)).toEqual([BOB, ANN]);
  });

  it('is empty without tokens', () => {
    expect(mentionedUserIds('hello @ann')).toEqual([]);
  });

  it.each([
    '<@ann>',
    `<@${ANN.slice(0, -1)}>`,
    `<@ ${ANN}>`,
    `<@${ANN}`,
    `@${ANN}`,
    `<@${ANN.replaceAll('-', '')}>`,
  ])('ignores the malformed token %j', (body) => {
    expect(mentionedUserIds(body)).toEqual([]);
  });

  it('can be called again on the same body (the pattern is global, its state is not kept)', () => {
    const body = mentionToken(ANN);
    expect(mentionedUserIds(body)).toEqual([ANN]);
    expect(mentionedUserIds(body)).toEqual([ANN]);
  });
});

describe('@here (UL-235)', () => {
  it('is the token <!here>', () => {
    expect(HERE_MENTION).toBe('<!here>');
    expect(mentionsHere('heads up <!here>, release at 5')).toBe(true);
  });

  it('is not a hand-typed @here or a lookalike', () => {
    expect(mentionsHere('@here <here> <!HERE> <! here> <@here>')).toBe(false);
  });

  it('is not a user mention', () => {
    expect(mentionedUserIds(HERE_MENTION)).toEqual([]);
  });
});

describe('MentionNewEvent', () => {
  it('names the event and accepts the payload', () => {
    expect(MENTION_NEW_EVENT).toBe('mention:new');
    expect(MentionKind.options).toEqual(['USER', 'HERE']);
    expect(
      MentionNewEvent.parse({
        channelId: ANN,
        messageId: BOB,
        seq: '1',
        authorId: ANN,
        kind: 'HERE',
      }).kind,
    ).toBe('HERE');
    const event = {
      channelId: ANN,
      messageId: BOB,
      seq: '42',
      authorId: ANN,
      kind: 'USER',
    };
    expect(MentionNewEvent.parse(event)).toEqual(event);
  });

  it('rejects a seq that is not a positive integer string', () => {
    const result = MentionNewEvent.safeParse({
      channelId: ANN,
      messageId: BOB,
      seq: 42,
      authorId: ANN,
      kind: 'USER',
    });
    expect(result.success).toBe(false);
  });
});

describe('my mentions (UL-311)', () => {
  it('defaults the page size and caps it', () => {
    expect(ListMyMentionsQuerySchema.parse({})).toEqual({ limit: MY_MENTIONS_PAGE_DEFAULT_LIMIT });
    expect(ListMyMentionsQuerySchema.parse({ limit: '50' })).toEqual({ limit: 50 });
    for (const limit of ['0', '51', '-1', '1.5', 'all']) {
      expect(ListMyMentionsQuerySchema.safeParse({ limit }).success).toBe(false);
    }
  });

  it('round-trips the cursor', () => {
    const cursor = myMentionsCursor('2026-12-10T10:00:00.123Z', ANN);
    expect(ListMyMentionsQuerySchema.parse({ cursor }).cursor).toBe(cursor);
    expect(parseMyMentionsCursor(cursor)).toEqual({
      createdAt: new Date('2026-12-10T10:00:00.123Z'),
      id: ANN,
    });
  });

  it.each([
    'yesterday',
    `x_${ANN}`,
    '2026-12-10T10:00:00.123Z_1',
    // The right shape, but no such date, and one Postgres has no year for.
    `2026-13-45T99:99:99Z_${ANN}`,
    `0000-01-01T00:00:00Z_${ANN}`,
  ])('refuses the cursor %j', (cursor) => {
    expect(ListMyMentionsQuerySchema.safeParse({ cursor }).success).toBe(false);
  });

  it('accepts a channel message and a thread reply, and drops a body', () => {
    const item = {
      id: ANN,
      kind: 'USER',
      createdAt: '2026-12-10T10:00:00.123Z',
      message: {
        id: BOB,
        channelId: ANN,
        seq: '7',
        threadRootId: null,
        excerpt: 'hi',
        author: { id: BOB, name: 'Bob' },
      },
      channel: { id: ANN, name: null, type: 'DM' },
    };
    const reply = { ...item, message: { ...item.message, seq: null, threadRootId: ANN } };
    const page = { items: [item, reply], nextCursor: null };
    expect(ListMyMentionsResponseSchema.parse(page)).toEqual(page);
    const leaky = { ...item, message: { ...item.message, body: 'raw' } };
    expect(ListMyMentionsResponseSchema.parse({ items: [leaky], nextCursor: null })).toEqual({
      items: [item],
      nextCursor: null,
    });
  });
});
