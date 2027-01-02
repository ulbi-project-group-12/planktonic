import { QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import {
  type ListChannelsResponse,
  type ListDirectMessagesResponse,
  MENTION_NEW_EVENT,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  READ_UPDATED_EVENT,
} from '@app/contracts';
import {
  type AppSocket,
  createQueryClient,
  getAuthMeQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
} from '@/shared/api';
import { applyChannelRead } from './unread-cache';
import { subscribeToUnread } from './unread-events';

const ME = '019a8f00-0000-7000-8000-000000000001';
const PEER = '019a8f00-0000-7000-8000-000000000004';
const GENERAL = '019a8f00-0000-7000-8000-0000000000e1';
const RANDOM = '019a8f00-0000-7000-8000-0000000000e2';
const DM = '019a8f00-0000-7000-8000-0000000000e3';

function fakeSocket() {
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event),
    emit: (event: string, payload: unknown) => handlers.get(event)?.(payload),
    handlers,
  };
}

function channel(id: string, lastReadSeq: string, unreadCount: number, mentionCount = 0) {
  return {
    id,
    name: id,
    description: '',
    type: 'PUBLIC' as const,
    archivedAt: null,
    lastReadSeq,
    unreadCount,
    mentionCount,
  };
}

function message(channelId: string, seq: string, authorId = PEER) {
  return {
    message: {
      id: '019a8f00-0000-7000-8000-0000000000f1',
      seq,
      channelId,
      authorId,
      clientMsgId: '019a8f00-0000-7000-8000-0000000000f2',
      body: 'hi',
      createdAt: '2026-12-10T10:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    },
  };
}

function setup() {
  const queryClient = createQueryClient({ retry: false });
  const listKey = getChannelListQueryKey('team', 'WEB');
  const dmKey = getChannelListDirectMessagesQueryKey('team');
  queryClient.setQueryData(getAuthMeQueryKey(), { id: ME });
  queryClient.setQueryData<ListChannelsResponse>(listKey, [
    channel(GENERAL, '10', 5),
    channel(RANDOM, '3', 0),
  ]);
  queryClient.setQueryData<ListDirectMessagesResponse>(dmKey, [
    {
      channelId: DM,
      peer: { userId: PEER, name: 'Boris', active: true },
      lastReadSeq: '1',
      unreadCount: 2,
      mentionCount: 0,
    },
  ]);
  const socket = fakeSocket();
  const unsubscribe = subscribeToUnread(
    queryClient,
    socket as unknown as Pick<AppSocket, 'on' | 'off'>,
  );
  const list = () => queryClient.getQueryData<ListChannelsResponse>(listKey);
  const dms = () => queryClient.getQueryData<ListDirectMessagesResponse>(dmKey);
  return { socket, unsubscribe, list, dms, queryClient };
}

describe('subscribeToUnread (UL-230)', () => {
  it('clears a counter read in another tab, forward only', () => {
    const { socket, list } = setup();
    socket.emit(READ_UPDATED_EVENT, {
      channelId: GENERAL,
      lastReadSeq: '13',
      unreadCount: 2,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '13', unreadCount: 2 });

    // An event older than what the cache knows changes nothing.
    socket.emit(READ_UPDATED_EVENT, {
      channelId: GENERAL,
      lastReadSeq: '11',
      unreadCount: 4,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '13', unreadCount: 2 });

    socket.emit(READ_UPDATED_EVENT, {
      channelId: GENERAL.toUpperCase(),
      lastReadSeq: '15',
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '15', unreadCount: 0 });
  });

  it('raises the counter of a channel that is not open, idempotently', () => {
    const { socket, list, dms } = setup();
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4'));
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4'));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 1 });
    socket.emit(MESSAGE_NEW_EVENT, message(DM, '5'));
    expect(dms()?.[0]).toMatchObject({ lastReadSeq: '1', unreadCount: 3 });
  });

  it("moves the pointer for the user's own message only when no foreign unread lies before it", () => {
    const { socket, list } = setup();
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4', ME));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '4', unreadCount: 0 });

    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16', ME));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '10', unreadCount: 5 });
  });

  it('reloads the server state instead of guessing across an unknown gap before an own send', () => {
    const { socket, list, queryClient } = setup();
    // RANDOM was read at 3. Its own 5 may be perfectly valid, but position 4 is still unknown to
    // this tab; only the server knows whether a foreign event for it is still on the way.
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '5', ME));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 0 });
    expect(queryClient.getQueryState(getChannelListQueryKey('team', 'WEB'))?.isInvalidated).toBe(
      true,
    );
  });

  it("keeps a newer message from someone else when the user's own older one arrives after it", () => {
    const { socket, list } = setup();
    // RANDOM was fully read at 3. A peer's 5 can overtake the user's own 4 on the way; 5 is
    // after the own message, so it does not block the server-approved move of the own pointer.
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '5'));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 1 });
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4', ME));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '4', unreadCount: 1 });
  });

  it('keeps a message that arrived after the server counted a mark', () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '17'));
    // The reply to a mark of 16, computed before 17 existed, says nothing is unread.
    applyChannelRead(queryClient, { channelId: GENERAL, lastReadSeq: '16', unreadCount: 0 });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '16', unreadCount: 1 });
  });

  it('reloads the lists when a delayed read from another tab may miss a newer message', () => {
    vi.useFakeTimers();
    const { socket, list, queryClient, unsubscribe } = setup();
    const key = getChannelListQueryKey('team', 'WEB');
    const read = (lastReadSeq: string, unreadCount: number) => {
      const event = { channelId: GENERAL, lastReadSeq, unreadCount, mentionCount: 0 };
      socket.emit(READ_UPDATED_EVENT, event);
    };
    read('11', 4);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16'));
    // An event this tab is already past costs no request.
    read('11', 4);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    // Counted before 16 existed: 13..15 and 16 are four, and the tab cannot know that.
    read('12', 3);
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '12', unreadCount: 4 });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    unsubscribe();
    vi.useRealTimers();
  });

  it('loads the lists again after a read that came without counts, but not after an old one', () => {
    vi.useFakeTimers();
    const { socket, list, queryClient, unsubscribe } = setup();
    const state = () => queryClient.getQueryState(getChannelListQueryKey('team', 'WEB'));
    // 11..15 came with the list, so this tab cannot tell that all five are read now.
    socket.emit(READ_UPDATED_EVENT, { channelId: GENERAL, lastReadSeq: '9' });
    vi.advanceTimersByTime(60_000);
    expect(state()?.isInvalidated).toBe(false);
    socket.emit(READ_UPDATED_EVENT, { channelId: GENERAL, lastReadSeq: '15' });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '15', unreadCount: 5 });
    vi.advanceTimersByTime(5_000);
    expect(state()?.isInvalidated).toBe(true);
    unsubscribe();
    vi.useRealTimers();
  });

  it('waits for a pause in the chat before it loads a suspect list again', async () => {
    vi.useFakeTimers();
    const { socket, queryClient, unsubscribe } = setup();
    const queryKey = getChannelListQueryKey('team', 'WEB');
    let loads = 0;
    const observer = new QueryObserver<ListChannelsResponse>(queryClient, {
      queryKey,
      staleTime: Infinity,
      queryFn: () => {
        loads += 1;
        // The user's own messages above the pointer keep the count below the distance to it.
        return [channel(GENERAL, '10', 2)];
      },
    });
    const stopObserving = observer.subscribe(() => undefined);
    let seq = 15;
    const talk = async (messages: number, everyMs: number) => {
      for (let sent = 0; sent < messages; sent += 1) {
        seq += 1;
        socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, String(seq)));
        await vi.advanceTimersByTimeAsync(everyMs);
      }
    };
    try {
      await queryClient.refetchQueries({ queryKey });
      loads = 0;
      await talk(300, 100);
      expect(loads).toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(loads).toBe(1);

      // A chat that never pauses: the list is loaded about once a minute, not never.
      loads = 0;
      await talk(6_000, 100);
      expect(loads).toBeGreaterThanOrEqual(5);
      expect(loads).toBeLessThanOrEqual(10);
    } finally {
      stopObserving();
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("takes nothing the previous user of this tab knew for the next user's own messages", () => {
    const { socket, list, queryClient } = setup();
    const key = getChannelListQueryKey('team', 'WEB');
    // The first user's own 12, behind a gap that keeps the position remembered.
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '12', ME));

    // They sign out; PEER signs in to the same tab, with 12 unread after their pointer.
    queryClient.removeQueries();
    queryClient.setQueryData(getAuthMeQueryKey(), { id: PEER });
    queryClient.setQueryData<ListChannelsResponse>(key, [channel(GENERAL, '11', 1)]);
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '13', PEER));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '11', unreadCount: 1 });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('counts nothing until it knows who the user is', () => {
    const { socket, list, queryClient } = setup();
    queryClient.removeQueries({ queryKey: getAuthMeQueryKey() });
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4', ME));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 0 });
  });

  it('loads only the list of the channel after a message that came before the user was known', () => {
    vi.useFakeTimers();
    const { socket, queryClient, unsubscribe } = setup();
    queryClient.removeQueries({ queryKey: getAuthMeQueryKey() });
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16'));
    vi.advanceTimersByTime(5_000);
    const channels = queryClient.getQueryState(getChannelListQueryKey('team', 'WEB'));
    const dms = queryClient.getQueryState(getChannelListDirectMessagesQueryKey('team'));
    expect(channels?.isInvalidated).toBe(true);
    expect(dms?.isInvalidated).toBe(false);
    unsubscribe();
    vi.useRealTimers();
  });

  it('ignores malformed payloads and stops listening on unsubscribe', () => {
    const { socket, list, unsubscribe } = setup();
    socket.emit(READ_UPDATED_EVENT, { channelId: 'nope', lastReadSeq: 'x' });
    socket.emit(MESSAGE_NEW_EVENT, { message: {} });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '10', unreadCount: 5 });
    unsubscribe();
    expect(socket.handlers.size).toBe(0);
  });
});

function mention(channelId: string, seq: string) {
  return {
    channelId,
    messageId: '019a8f00-0000-7000-8000-0000000000f3',
    seq,
    authorId: PEER,
    kind: 'USER' as const,
  };
}

describe('unread mentions (UL-236)', () => {
  it('raises the mention counter of a channel that is not open, inside its unread count', () => {
    const { socket, list } = setup();
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4'));
    socket.emit(MENTION_NEW_EVENT, mention(RANDOM, '4'));
    expect(list()?.[1]).toMatchObject({ unreadCount: 1, mentionCount: 1 });

    // The mention can overtake its own message, and 5 before it: the unread count follows it up.
    socket.emit(MENTION_NEW_EVENT, mention(RANDOM, '6'));
    expect(list()?.[1]).toMatchObject({ unreadCount: 3, mentionCount: 2 });
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '5'));
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '6'));
    expect(list()?.[1]).toMatchObject({ unreadCount: 3, mentionCount: 2 });
  });

  it('ignores a mention at or below the pointer', () => {
    const { socket, list } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '9'));
    expect(list()?.[0]).toMatchObject({ mentionCount: 0 });
  });

  it('a read in another tab takes the server count of the mentions left', () => {
    const { socket, list } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '12'));
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '14'));
    expect(list()?.[0]).toMatchObject({ mentionCount: 2 });

    socket.emit(READ_UPDATED_EVENT, {
      channelId: GENERAL,
      lastReadSeq: '13',
      unreadCount: 2,
      mentionCount: 1,
    });
    // Two above 13 reach to 15: the server has counted 14, whose event was here first.
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '13', unreadCount: 2, mentionCount: 1 });

    socket.emit(READ_UPDATED_EVENT, {
      channelId: GENERAL,
      lastReadSeq: '15',
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ unreadCount: 0, mentionCount: 0 });
  });

  it('a late mark reply does not erase a mention that arrived after the server counted', () => {
    const { socket, list, queryClient } = setup();
    // The reply to a mark of 15 is in flight when message 16 and its mention arrive.
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16'));
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '16'));
    applyChannelRead(queryClient, {
      channelId: GENERAL,
      lastReadSeq: '15',
      unreadCount: 0,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '15', unreadCount: 1, mentionCount: 1 });
  });

  it('reloads the lists after a mention, so a count the list already had settles', () => {
    const { socket, queryClient } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(RANDOM, '4'));
    const state = queryClient.getQueryState(getChannelListQueryKey('team', 'WEB'));
    expect(state?.isInvalidated).toBe(true);
  });

  it("the user's own message does not clear a foreign unread mention before it", () => {
    const { socket, list } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '12'));
    // 12 is one of the five the list counted; 13 to 15 have no event, and are in the five too.
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16', ME));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '10', unreadCount: 5, mentionCount: 1 });
  });

  it('ignores a malformed mention and stops listening to it on unsubscribe', () => {
    const { socket, list, unsubscribe } = setup();
    socket.emit(MENTION_NEW_EVENT, { channelId: RANDOM, seq: 'x' });
    expect(list()?.[1]).toMatchObject({ mentionCount: 0 });
    unsubscribe();
    expect(socket.handlers.has(MENTION_NEW_EVENT)).toBe(false);
  });
});

/** The tombstone `message:deleted` carries: empty body, `deletedAt` set, version up. */
function deleted(channelId: string, seq: string) {
  const { message: row } = message(channelId, seq);
  return {
    message: { ...row, body: '', version: 2, deletedAt: '2026-12-10T10:05:00.000Z' },
  };
}

/** `message:updated` after an edit: new body, `editedAt` set, version up. */
function edited(channelId: string, seq: string) {
  const { message: row } = message(channelId, seq);
  return {
    message: { ...row, body: 'hi all', version: 2, editedAt: '2026-12-10T10:05:00.000Z' },
  };
}

describe('mentions taken away by a delete or an edit (UL-587)', () => {
  /** The sidebar list mounted as the app has it, its next load answering with `server`. */
  function mounted(server: ListChannelsResponse) {
    const context = setup();
    const queryFn = vi.fn(() => Promise.resolve(server));
    const observer = new QueryObserver(context.queryClient, {
      queryKey: getChannelListQueryKey('team', 'WEB'),
      queryFn,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);
    return { ...context, queryFn, stop };
  }

  it('does not bring a taken away mention back with the next mark', () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '16'));
    socket.emit(MESSAGE_UPDATED_EVENT, edited(GENERAL, '16'));
    applyChannelRead(queryClient, {
      channelId: GENERAL,
      lastReadSeq: '15',
      unreadCount: 1,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '15', unreadCount: 1, mentionCount: 0 });
  });

  it('does not count a mention whose message was deleted before its event came', () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MESSAGE_DELETED_EVENT, deleted(GENERAL, '16'));
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '16'));
    // The deleted message keeps its unread position.
    expect(list()?.[0]).toMatchObject({ unreadCount: 6, mentionCount: 0 });
    applyChannelRead(queryClient, {
      channelId: GENERAL,
      lastReadSeq: '15',
      unreadCount: 1,
      mentionCount: 0,
    });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '15', unreadCount: 1, mentionCount: 0 });

    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '17'));
    expect(list()?.[0]).toMatchObject({ unreadCount: 2, mentionCount: 1 });
  });

  it.each([
    ['message:deleted', MESSAGE_DELETED_EVENT, deleted],
    ['message:updated', MESSAGE_UPDATED_EVENT, edited],
  ])('%s: the mention badge clears without a reload of the page', async (_name, event, payload) => {
    // RANDOM shows one unread message that mentions the user; the server has since dropped the
    // mention with the delete or the edit, and its next list load says so.
    const { socket, list, queryClient, queryFn, stop } = mounted([
      channel(GENERAL, '10', 5),
      channel(RANDOM, '4', 1, 0),
    ]);
    // Cached and fresh: mounting it loads nothing.
    expect(queryFn).not.toHaveBeenCalled();
    queryClient.setQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB'), [
      channel(GENERAL, '10', 5),
      channel(RANDOM, '4', 1, 1),
    ]);
    expect(list()?.[1]).toMatchObject({ mentionCount: 1 });

    socket.emit(event, payload(RANDOM, '5'));
    await vi.waitFor(() => {
      expect(list()?.[1]).toMatchObject({ unreadCount: 1, mentionCount: 0 });
    });
    expect(queryFn).toHaveBeenCalledTimes(1);
    stop();
  });

  it('reloads nothing when no mention badge could change', () => {
    const { socket, queryClient } = setup();
    const state = () => queryClient.getQueryState(getChannelListQueryKey('team', 'WEB'));
    // GENERAL has unread messages but no mentions; RANDOM has none at all.
    socket.emit(MESSAGE_DELETED_EVENT, deleted(GENERAL, '12'));
    socket.emit(MESSAGE_UPDATED_EVENT, edited(RANDOM, '2'));
    expect(state()?.isInvalidated).toBe(false);
  });

  it('reloads nothing for a message at or below the read pointer', () => {
    const { socket, queryClient } = setup();
    const key = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(key, [
      channel(GENERAL, '10', 5, 2),
      channel(RANDOM, '3', 0),
    ]);
    socket.emit(MESSAGE_DELETED_EVENT, deleted(GENERAL, '10'));
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    socket.emit(MESSAGE_DELETED_EVENT, deleted(GENERAL, '11'));
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('reloads only the list that has the channel', () => {
    const { socket, queryClient } = setup();
    const listKey = getChannelListQueryKey('team', 'WEB');
    const dmKey = getChannelListDirectMessagesQueryKey('team');
    queryClient.setQueryData<ListDirectMessagesResponse>(dmKey, (cached) =>
      cached?.map((entry) => ({ ...entry, mentionCount: 1 })),
    );
    socket.emit(MESSAGE_UPDATED_EVENT, edited(DM, '2'));
    expect(queryClient.getQueryState(dmKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);
  });

  it('ignores malformed payloads and stops listening on unsubscribe', () => {
    const { socket, queryClient, unsubscribe } = setup();
    const key = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(key, [channel(GENERAL, '10', 5, 2)]);
    socket.emit(MESSAGE_DELETED_EVENT, { message: { channelId: GENERAL, seq: 'x' } });
    socket.emit(MESSAGE_UPDATED_EVENT, { message: {} });
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    unsubscribe();
    expect(socket.handlers.has(MESSAGE_DELETED_EVENT)).toBe(false);
    expect(socket.handlers.has(MESSAGE_UPDATED_EVENT)).toBe(false);
  });
});

describe('pull request messages signed by the user (UL-1044)', () => {
  /** The user connected the repository: the server signs the message with their id. */
  const pullRequestMessage = (channelId: string, seq: string) => ({
    message: {
      ...message(channelId, seq, ME).message,
      pullRequest: {
        number: 12,
        title: 'Add the launch checklist',
        url: 'https://github.com/acme/web/pull/12',
        authorLogin: 'octocat',
        state: 'OPEN' as const,
        ciState: null,
        reviewState: null,
        reviewRequested: 0,
      },
    },
  });
  const isReloaded = (queryClient: ReturnType<typeof setup>['queryClient']) =>
    queryClient.getQueryState(getChannelListQueryKey('team', 'WEB'))?.isInvalidated;

  it('count as unread once each, leave the pointer, and load nothing', () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MESSAGE_NEW_EVENT, pullRequestMessage(RANDOM, '4'));
    socket.emit(MESSAGE_NEW_EVENT, pullRequestMessage(RANDOM, '4'));
    socket.emit(MESSAGE_NEW_EVENT, pullRequestMessage(RANDOM, '5'));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 2 });
    expect(isReloaded(queryClient)).toBe(false);
  });

  it("stay unread behind the user's next own message, which is not counted", () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MESSAGE_NEW_EVENT, pullRequestMessage(RANDOM, '4'));
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '5', ME));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 1 });
    expect(isReloaded(queryClient)).toBe(false);
  });

  it('do not change the count when they are brought up to date', () => {
    const { socket, list } = setup();
    socket.emit(MESSAGE_NEW_EVENT, pullRequestMessage(RANDOM, '4'));
    const changed = pullRequestMessage(RANDOM, '4');
    socket.emit(MESSAGE_UPDATED_EVENT, { message: { ...changed.message, version: 2 } });
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 1 });
  });

  it('are gone from the count once they are read', () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MESSAGE_NEW_EVENT, pullRequestMessage(RANDOM, '4'));
    const read = { channelId: RANDOM, lastReadSeq: '4', unreadCount: 0, mentionCount: 0 };
    applyChannelRead(queryClient, read, 4n);
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '4', unreadCount: 0 });
  });
});
