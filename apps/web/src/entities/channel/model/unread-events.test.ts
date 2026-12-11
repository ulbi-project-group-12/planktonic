import { describe, expect, it } from 'vitest';
import {
  type ListChannelsResponse,
  type ListDirectMessagesResponse,
  MENTION_NEW_EVENT,
  MESSAGE_NEW_EVENT,
  READ_UPDATED_EVENT,
} from '@app/contracts';
import {
  type AppSocket,
  createQueryClient,
  getAuthMeQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
} from '@/shared/api';
import { applyChannelRead, registerOpenChannel } from './unread-cache';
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
    socket.emit(READ_UPDATED_EVENT, { channelId: GENERAL, lastReadSeq: '13', mentionCount: 0 });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '13', unreadCount: 2 });

    // An event older than what the cache knows changes nothing.
    socket.emit(READ_UPDATED_EVENT, { channelId: GENERAL, lastReadSeq: '11', mentionCount: 0 });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '13', unreadCount: 2 });

    socket.emit(READ_UPDATED_EVENT, {
      channelId: GENERAL.toUpperCase(),
      lastReadSeq: '15',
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
    expect(dms()?.[0]).toMatchObject({ lastReadSeq: '1', unreadCount: 4 });
  });

  it('leaves the open channel alone: its feed marks it read', () => {
    const { socket, list } = setup();
    const close = registerOpenChannel(RANDOM);
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4'));
    expect(list()?.[1]).toMatchObject({ unreadCount: 0 });
    close();
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '5'));
    expect(list()?.[1]).toMatchObject({ unreadCount: 2 });
  });

  it("treats the user's own message as read", () => {
    const { socket, list } = setup();
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16', ME));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '16', unreadCount: 0 });
  });

  it("keeps a newer message from someone else when the user's own older one arrives after it", () => {
    const { socket, list } = setup();
    // The cache knows seq 15; a peer's 17 overtakes the user's own 16 on the way.
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '17'));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '10', unreadCount: 7 });
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16', ME));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '16', unreadCount: 1 });
  });

  it('keeps a message that arrived after the server counted a mark', () => {
    const { socket, list, queryClient } = setup();
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '17'));
    // The reply to a mark of 16, computed before 17 existed, says nothing is unread.
    applyChannelRead(queryClient, { channelId: GENERAL, lastReadSeq: '16', unreadCount: 0 });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '16', unreadCount: 1 });
  });

  it('counts nothing until it knows who the user is', () => {
    const { socket, list, queryClient } = setup();
    queryClient.removeQueries({ queryKey: getAuthMeQueryKey() });
    socket.emit(MESSAGE_NEW_EVENT, message(RANDOM, '4', ME));
    expect(list()?.[1]).toMatchObject({ lastReadSeq: '3', unreadCount: 0 });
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

    // The mention can overtake its own message: the unread count follows it up.
    socket.emit(MENTION_NEW_EVENT, mention(RANDOM, '6'));
    expect(list()?.[1]).toMatchObject({ unreadCount: 3, mentionCount: 2 });
  });

  it('ignores a mention at or below the pointer, and one in the open channel', () => {
    const { socket, list } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '9'));
    expect(list()?.[0]).toMatchObject({ mentionCount: 0 });

    const close = registerOpenChannel(RANDOM);
    socket.emit(MENTION_NEW_EVENT, mention(RANDOM, '4'));
    expect(list()?.[1]).toMatchObject({ mentionCount: 0 });
    close();
  });

  it('a read in another tab takes the server count of the mentions left', () => {
    const { socket, list } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '12'));
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '14'));
    expect(list()?.[0]).toMatchObject({ mentionCount: 2 });

    socket.emit(READ_UPDATED_EVENT, { channelId: GENERAL, lastReadSeq: '13', mentionCount: 1 });
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '13', unreadCount: 2, mentionCount: 1 });

    socket.emit(READ_UPDATED_EVENT, { channelId: GENERAL, lastReadSeq: '15', mentionCount: 0 });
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

  it("the user's own message reads the channel: no unread left, so no mentions either", () => {
    const { socket, list } = setup();
    socket.emit(MENTION_NEW_EVENT, mention(GENERAL, '12'));
    socket.emit(MESSAGE_NEW_EVENT, message(GENERAL, '16', ME));
    expect(list()?.[0]).toMatchObject({ lastReadSeq: '16', unreadCount: 0, mentionCount: 0 });
  });

  it('ignores a malformed mention and stops listening to it on unsubscribe', () => {
    const { socket, list, unsubscribe } = setup();
    socket.emit(MENTION_NEW_EVENT, { channelId: RANDOM, seq: 'x' });
    expect(list()?.[1]).toMatchObject({ mentionCount: 0 });
    unsubscribe();
    expect(socket.handlers.has(MENTION_NEW_EVENT)).toBe(false);
  });
});
