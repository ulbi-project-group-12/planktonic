import { describe, expect, it } from 'vitest';
import type { ListChannelsResponse } from '@app/contracts';
import {
  createQueryClient,
  getAuthMeQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
} from '@/shared/api';
import {
  applyChannelMention,
  applyChannelMessage,
  applyChannelOwnMessage,
  applyChannelRead,
  beginListLoad,
  findChannelUnread,
  settleLoadedList,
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

  it('an own message moves the pointer along consecutive proven own positions', () => {
    const { queryClient, unread } = setup('10', 0);
    expect(applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '11' })).toBe('moved');
    expect(applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' })).toBe('moved');
    expect(unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 0 });
  });

  it('does not guess across an unknown position before an own message', () => {
    const { queryClient, unread } = setup('10', 0);
    expect(applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' })).toBe(
      'uncertain',
    );
    expect(unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 0 });

    // The delayed event proves position 11 foreign: the guessed move that did not happen would
    // have hidden it behind the read pointer for this visit.
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '11' });
    expect(unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 1 });
  });

  it('an own message never clears foreign unread messages that were already there', () => {
    const { queryClient, unread } = setup('10', 2);
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' });
    expect(unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 2 });
  });

  it('does not decide the first-send edge at a zero pointer locally', () => {
    const { queryClient, unread } = setup('0', 0);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '11' });
    // With no positive read pointer there may be no read-state row at all. The server then starts
    // a first own send at its own seq even though foreign 11 lies before it; with a row it blocks.
    expect(applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' })).toBe(
      'uncertain',
    );
    expect(unread()).toMatchObject({ lastReadSeq: '0', unreadCount: 1 });
  });

  it('lets one uncertain cached copy of the channel ask the server instead of trusting another', () => {
    const { queryClient } = setup('0', 0);
    // Positions 11 and 12 are facts. A fresh copy read through 10 can prove the own chain; a
    // stale copy of the same channel still at zero cannot, because positions 1..10 are unknown.
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' });
    applyChannelRead(queryClient, { channelId: CHANNEL, lastReadSeq: '10', unreadCount: 0 });
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey('team'), [
      { channelId: CHANNEL, lastReadSeq: '0', unreadCount: 0, mentionCount: 0 },
    ]);

    expect(applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '12' })).toBe(
      'uncertain',
    );
  });

  it('a foreign message that arrived before a delayed own event blocks it only when it is before it', () => {
    const before = setup('10', 0);
    applyChannelMessage(before.queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelOwnMessage(before.queryClient, { channelId: CHANNEL, seq: '12' });
    expect(before.unread()).toMatchObject({ lastReadSeq: '10', unreadCount: 1 });

    // A foreign 13 is after the own 12 and does not block it. The own events themselves may be
    // overtaken too: once 11 arrives, the consecutive own 11–12 chain proves the interval.
    const after = setup('10', 0);
    applyChannelMessage(after.queryClient, { channelId: CHANNEL, seq: '13' });
    expect(applyChannelOwnMessage(after.queryClient, { channelId: CHANNEL, seq: '12' })).toBe(
      'uncertain',
    );
    expect(applyChannelOwnMessage(after.queryClient, { channelId: CHANNEL, seq: '11' })).toBe(
      'moved',
    );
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

  it('an own message that takes back a guess leaves no more mentions than unread messages', () => {
    const { queryClient, unread } = setup('50', 0);
    applyChannelMention(queryClient, { channelId: CHANNEL, seq: '51' });
    // The list has counted the mention at 53 before its event; 52 is the user's own, not known here.
    queryClient.setQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB'), [
      entry('50', 2, 2),
    ]);
    applyChannelMention(queryClient, { channelId: CHANNEL, seq: '53' });
    expect(unread()).toMatchObject({ unreadCount: 3, mentionCount: 3 });
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '52' });
    expect(unread()).toMatchObject({ unreadCount: 2, mentionCount: 2 });
  });

  it('a read counts no gap before an own message, which only the server can settle', () => {
    const { queryClient, unread } = setup('50', 0);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '51' });
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '54' });
    applyChannelRead(queryClient, {
      channelId: CHANNEL,
      lastReadSeq: '51',
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(unread()?.unreadCount).toBe(0);
  });

  it('a read counts no own message known inside a skipped stretch', () => {
    const { queryClient, unread } = setup('50', 0);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '51' });
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '53' });
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '54' });
    applyChannelRead(queryClient, {
      channelId: CHANNEL,
      lastReadSeq: '51',
      unreadCount: 0,
      mentionCount: 0,
    });
    // 52, which no event has named, and 54.
    expect(unread()?.unreadCount).toBe(2);
  });

  it('asks the server about a gap before an own message only while the gap can be unread', () => {
    const { queryClient } = setup('50', 0);
    const own = (seq: string) => applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq });
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '51' });
    expect(own('53')).toBe('uncertain');
    expect(own('52')).toBe('blocked');
    // The skipped 53 is the user's own: everything that can be unread is counted.
    expect(own('54')).toBe('blocked');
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

  it('adds to the count of a mark only what came after it was sent', () => {
    // 11..16 with an own 14 this tab does not know, then 17 before the mark and 18 after it.
    const { queryClient, unread } = setup('10', 5);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '17' });
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '18' });
    applyChannelRead(queryClient, { channelId: CHANNEL, lastReadSeq: '11', unreadCount: 5 }, 17n);
    expect(unread()).toMatchObject({ lastReadSeq: '11', unreadCount: 6 });
  });

  it('asks for no load when live events prove what the server had not counted yet', () => {
    const { queryClient, unread } = setup('10', 5);
    const read = (lastReadSeq: string, unreadCount: number) =>
      applyChannelRead(queryClient, {
        channelId: CHANNEL,
        lastReadSeq,
        unreadCount,
        mentionCount: 0,
      });
    for (const seq of ['16', '17']) applyChannelMessage(queryClient, { channelId: CHANNEL, seq });
    // 13..15 came with the list: whose they are is not known here.
    expect(read('12', 4)).toHaveLength(1);
    expect(unread()?.unreadCount).toBe(5);
    expect(read('15', 1)).toEqual([]);
    expect(unread()).toMatchObject({ lastReadSeq: '15', unreadCount: 2 });
  });

  it('is not held down by a count here that was lower than the one of the server', () => {
    const { queryClient, unread } = setup('10', 2);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '20' });
    applyChannelRead(queryClient, { channelId: CHANNEL, lastReadSeq: '12', unreadCount: 4 });
    expect(unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 5 });
  });

  it('an answer that a newer one has overtaken still teaches about own messages (UL-837)', () => {
    // 11 is the user's own and unknown here, 12 foreign, 13 own, 14 foreign.
    const queryClient = createQueryClient({ retry: false });
    const lists = ['WEB', 'MOBILE'].map((project) => {
      const key = getChannelListQueryKey('team', project);
      const answer = (unreadCount: number) =>
        queryClient.setQueryData<ListChannelsResponse>(key, [entry('10', unreadCount)]);
      answer(0);
      const query = queryClient.getQueryCache().find({ queryKey: key });
      if (!query) throw new Error('no list');
      return {
        begin: () => {
          beginListLoad(queryClient, query.queryHash);
        },
        settle: (unreadCount: number) => {
          answer(unreadCount);
          settleLoadedList(queryClient, query);
        },
        count: () => queryClient.getQueryData<ListChannelsResponse>(key)?.[0]?.unreadCount,
      };
    });
    const [web, mobile] = lists;
    if (!web || !mobile) throw new Error('no lists');
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '12' });
    mobile.begin();
    applyChannelOwnMessage(queryClient, { channelId: CHANNEL, seq: '13' });
    // The faster answer has counted 12 and 14, whose event is still on the way.
    web.begin();
    web.settle(2);
    // The slower one had counted before 13: with it, two of 11..13 are known to be own.
    mobile.settle(1);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '14' });
    expect([web.count(), mobile.count()]).toEqual([2, 2]);
  });

  it('without server counts, a legacy read subtracts only known foreign positions', () => {
    const { queryClient, unread } = setup('10', 5);
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '11' });
    applyChannelRead(queryClient, { channelId: CHANNEL, lastReadSeq: '15' });
    // Five baseline foreign positions may be own-free or not; without the server count the cache
    // does not guess from the seq distance. Only the factually known foreign 11 is subtracted (the
    // list had counted it: only 11 itself can lie between the pointer and 11).
    expect(unread()).toMatchObject({ lastReadSeq: '15', unreadCount: 4 });
  });

  it("does not lower the next user's count by what the previous one knew, before auth/me loads", () => {
    const { queryClient, unread } = setup('10', 5);
    queryClient.setQueryData(getAuthMeQueryKey(), { id: 'first-user' });
    applyChannelMessage(queryClient, { channelId: CHANNEL, seq: '11' });
    queryClient.removeQueries();
    queryClient.setQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB'), [
      entry('10', 3),
    ]);
    applyChannelRead(queryClient, { channelId: CHANNEL, lastReadSeq: '12' });
    expect(unread()).toMatchObject({ lastReadSeq: '12', unreadCount: 3 });
  });
});
