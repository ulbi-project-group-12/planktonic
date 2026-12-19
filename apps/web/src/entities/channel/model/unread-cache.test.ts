import { describe, expect, it } from 'vitest';
import type { ListChannelsResponse } from '@app/contracts';
import { createQueryClient, getChannelListQueryKey } from '@/shared/api';
import {
  applyChannelMention,
  applyChannelMessage,
  applyChannelOwnMessage,
  applyChannelRead,
  findChannelUnread,
} from './unread-cache';

const CHANNEL = '019a8f00-0000-7000-8000-0000000000e1';

function entry(lastReadSeq: string, unreadCount: number, mentionCount = 0) {
  return {
    id: CHANNEL,
    name: 'general',
    description: '',
    type: 'PUBLIC' as const,
    archivedAt: null,
    lastReadSeq,
    unreadCount,
    mentionCount,
  };
}

function setup(lastReadSeq: string, unreadCount: number, mentionCount = 0) {
  const queryClient = createQueryClient({ retry: false });
  const key = getChannelListQueryKey('team', 'WEB');
  queryClient.setQueryData<ListChannelsResponse>(key, [
    entry(lastReadSeq, unreadCount, mentionCount),
  ]);
  return {
    queryClient,
    unread: () => findChannelUnread(queryClient, CHANNEL),
  };
}

describe('unread cache arithmetic (UL-788)', () => {
  it('a foreign message adds one, never the seq distance, and a repeated event adds nothing', () => {
    const { queryClient, unread } = setup('10', 2);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '30' });
    expect(unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 3 });
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '30' });
    expect(unread()?.unreadCount).toBe(3);
  });

  it('an own message moves the pointer only when no foreign unread lies before it', () => {
    const { queryClient, unread } = setup('10', 0);
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' });
    expect(unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 0 });
  });

  it('an own message never clears foreign unread messages that were already there', () => {
    const { queryClient, unread } = setup('10', 2);
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' });
    expect(unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 2 });
  });

  it('a foreign message that arrived before a delayed own event blocks it only when it is before it', () => {
    const before = setup('10', 0);
    applyChannelMessage(before.queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelOwnMessage(before.queryClient, { channelId: CHANNEL, seq: '12' });
    expect(before.unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 1 });

    const after = setup('10', 0);
    applyChannelMessage(after.queryClient, { channelId: CHANNEL, seq: '13' });
    applyChannelOwnMessage(after.queryClient, { channelId: CHANNEL, seq: '12' });
    expect(after.unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 1 });
  });

  it('a mention and its message are one foreign unread position whichever event arrives first', () => {
    const mentionFirst = setup('10', 0);
    applyChannelMention(mentionFirst.queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelMessage(mentionFirst.queryClient, { channelId: CHANNEL, seq: '11' });
    expect(mentionFirst.unread()).toMatchObject({ unreadCount: 1, mentionCount: 1 });

    const messageFirst = setup('10', 0);
    applyChannelMessage(messageFirst.queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelMention(messageFirst.queryClient, { channelId: CHANNEL, seq: '11' });
    expect(messageFirst.unread()).toMatchObject({ unreadCount: 1, mentionCount: 1 });
  });

  it('a newer server read state wins without seq-distance arithmetic, and an older one is ignored', () => {
    const { queryClient, unread } = setup('10', 5, 2);
    applyChannelRead(queryClient, {
      channelId: CHANNEL,
      lastReadSeq: '12',
      unreadCount: 4,
      mentionCount: 1,
    });
    expect(unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 4, mentionCount: 1 });

    applyChannelRead(queryClient, {
      channelId: CHANNEL,
      lastReadSeq: '11',
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 4, mentionCount: 1 });
  });

  it('a foreign message known after the server computed a mark is not erased by that mark', () => {
    const { queryClient, unread } = setup('10', 5, 0);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '17' });
    applyChannelMention(queryClient, { channelId: CHANNEL, seq: '17' });
    applyChannelRead(queryClient, {
      channelId: CHANNEL,
      lastReadSeq: '16',
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(unread()).toMatchObject({ lastReadSeq: '16', unreadCount: 1, mentionCount: 1 });
  });

  it('without server counts, a legacy read subtracts only known foreign positions', () => {
    const { queryClient, unread } = setup('10', 5);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelRead(queryClient, { channelId: CHANNEL, lastReadSeq: '15' });
    // Five baseline foreign positions may be own-free or not; without the server count the cache
    // does not guess from the seq distance. Only the factually known foreign 11 is subtracted.
    expect(unread()).toMatchObject({ lastReadSeq: '15', unreadCount: 5 });
  });
});
