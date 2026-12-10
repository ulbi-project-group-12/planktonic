import { describe, expect, it } from 'vitest';
import { ListChannelsResponseSchema, ListDirectMessagesResponseSchema } from './channel.js';
import {
  ChannelUnreadSchema,
  MarkChannelReadRequestSchema,
  MarkChannelReadResponseSchema,
  ReadSeq,
} from './read-state.js';

describe('ReadSeq', () => {
  it.each(['0', '1', '9007199254740993'])('accepts %s', (value) => {
    expect(ReadSeq.safeParse(value).success).toBe(true);
  });

  it.each(['00', '01', '-1', '1.5', '', 3])('rejects %j', (value) => {
    expect(ReadSeq.safeParse(value).success).toBe(false);
  });
});

describe('ChannelUnreadSchema', () => {
  it('accepts a channel never read', () => {
    expect(
      ChannelUnreadSchema.parse({ lastReadSeq: '0', unreadCount: 12, mentionCount: 2 }),
    ).toEqual({
      lastReadSeq: '0',
      unreadCount: 12,
      mentionCount: 2,
    });
  });

  it.each([-1, 1.5])('rejects the count %j', (unreadCount) => {
    expect(
      ChannelUnreadSchema.safeParse({ lastReadSeq: '3', unreadCount, mentionCount: 0 }).success,
    ).toBe(false);
  });

  it.each([-1, 1.5, undefined])('rejects the mention count %j (UL-236)', (mentionCount) => {
    expect(
      ChannelUnreadSchema.safeParse({ lastReadSeq: '3', unreadCount: 4, mentionCount }).success,
    ).toBe(false);
  });
});

describe('MarkChannelReadRequestSchema', () => {
  it('takes a message seq', () => {
    expect(MarkChannelReadRequestSchema.parse({ seq: '50' })).toEqual({ seq: '50' });
  });

  it.each([{ seq: '0' }, { seq: 50 }, {}])('rejects %j', (body) => {
    expect(MarkChannelReadRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('MarkChannelReadResponseSchema', () => {
  it('carries the channel and its stored state', () => {
    const response = {
      channelId: '00000000-0000-7000-8000-000000000001',
      lastReadSeq: '50',
      unreadCount: 0,
      mentionCount: 0,
    };
    expect(MarkChannelReadResponseSchema.parse(response)).toEqual(response);
  });
});

describe('list responses', () => {
  it('require the unread state on every project channel', () => {
    const channel = {
      id: '00000000-0000-7000-8000-000000000001',
      name: 'general',
      description: '',
      type: 'PUBLIC',
      archivedAt: null,
    };
    expect(ListChannelsResponseSchema.safeParse([channel]).success).toBe(false);
    expect(
      ListChannelsResponseSchema.safeParse([
        { ...channel, lastReadSeq: '2', unreadCount: 1, mentionCount: 1 },
      ]).success,
    ).toBe(true);
  });

  it('require the unread state on every DM', () => {
    const dm = {
      channelId: '00000000-0000-7000-8000-000000000001',
      peer: { userId: '00000000-0000-7000-8000-000000000002', name: 'Ann', active: true },
    };
    expect(ListDirectMessagesResponseSchema.safeParse([dm]).success).toBe(false);
    expect(
      ListDirectMessagesResponseSchema.safeParse([
        { ...dm, lastReadSeq: '0', unreadCount: 0, mentionCount: 0 },
      ]).success,
    ).toBe(true);
  });
});
