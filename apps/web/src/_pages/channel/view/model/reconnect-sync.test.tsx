import { focusManager, type InfiniteData } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { io } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import {
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  type MessageResponse,
} from '@app/contracts';
import { subscribeToChannelAccess } from '@/entities/channel';
import { ConnectionBanner, SYNCING_MIN_VISIBLE_MS } from '@/features/connection-status';
import {
  createQueryClient,
  getChannelListQueryKey,
  getConnectionState,
  getSocket,
  resetConnectionStore,
  resetSocket,
  type MessagesList200,
  useUnconfirmedState,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, renderWithIntl } from '@/shared/lib/testing';
import { beforeEach } from 'vitest';
import { getNewMessagesStore } from './new-messages';
import { threadQueryKey, useThread, useThreadCatchUp } from './thread';
import { messagesQueryKey, subscribeToChannelMessages, useChannelMessages } from './messages';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

beforeEach(() => {
  resetConnectionStore();
  resetSocket();
});

const CHANNEL = '00000000-0000-7000-8000-000000000101';
const AUTHOR = '00000000-0000-7000-8000-000000000102';

function msg(seq: number): MessageResponse {
  const n = String(seq).padStart(12, '0');
  return {
    id: `11000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId: CHANNEL,
    authorId: AUTHOR,
    clientMsgId: `21000000-0000-7000-8000-${n}`,
    body: `message ${String(seq)}`,
    createdAt: '2026-11-18T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

type Handler = (...args: unknown[]) => void;

function emitter() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on(event: string, listener: Handler) {
      const set = listeners.get(event) ?? new Set<Handler>();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: string, listener: Handler) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
}

/** The slice of a socket.io-client socket this scenario uses, with manual network control. */
function fakeSocket() {
  const base = emitter();
  const fake = {
    ...base,
    io: emitter(),
    connected: false,
    active: false,
    connect: vi.fn(() => {
      fake.active = true;
    }),
    disconnect: vi.fn(() => {
      fake.connected = false;
      fake.active = false;
    }),
    accept() {
      fake.connected = true;
      base.emit('connect');
    },
    drop() {
      fake.connected = false;
      base.emit('disconnect', 'transport close');
    },
    message(message: MessageResponse) {
      base.emit(MESSAGE_NEW_EVENT, { message });
    },
    messageUpdated(message: MessageResponse) {
      base.emit(MESSAGE_UPDATED_EVENT, { message });
    },
    messageDeleted(message: MessageResponse) {
      base.emit(MESSAGE_DELETED_EVENT, { message });
    },
  };
  return fake;
}

function feedData(messages: MessageResponse[]): InfiniteData<MessagesList200, null> {
  return { pages: [{ messages, hasMore: false }], pageParams: [null] };
}

function StateProbe() {
  useChannelMessages(CHANNEL, AUTHOR);
  const state = useUnconfirmedState(messagesQueryKey(CHANNEL));
  return createElement('output', { 'data-testid': 'state' }, state ?? 'shown');
}

function ThreadProbe({ rootId }: { rootId: string }) {
  useThread(CHANNEL, rootId);
  useThreadCatchUp(CHANNEL, rootId);
  return null;
}

function MessagesProbe() {
  useChannelMessages(CHANNEL, AUTHOR);
  return null;
}

describe('reconnect catch-up integration (UL-186)', () => {
  it('shows reconnecting then syncing, fills the offline gap in order and hides the banner', async () => {
    const stored = [msg(1), msg(2)];
    let gate: Promise<void> = Promise.resolve();
    const holdCatchUp = () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    };
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const url = new URL(request.url);
        const afterSeq = url.searchParams.get('afterSeq');
        if (afterSeq !== null) {
          await gate;
          return HttpResponse.json({
            messages: stored.filter((message) => BigInt(message.seq) > BigInt(afterSeq)),
            hasMore: false,
          });
        }
        return HttpResponse.json({ messages: stored.slice(-50), hasMore: false });
      }),
    );

    const transport = fakeSocket();
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const socket = getSocket();
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(messagesQueryKey(CHANNEL), feedData([...stored]));
    const channelListKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData(channelListKey, []);
    renderWithIntl(<ConnectionBanner />);
    const unsubscribeAccess = subscribeToChannelAccess(queryClient, socket);
    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);

    act(() => {
      transport.accept();
    });
    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    // No `open` event here, so this first connect counts as a reconnect's syncing: its banner is
    // held for its minimum display time (UL-479) before the region empties.
    await waitFor(
      () => {
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
      },
      { timeout: SYNCING_MIN_VISIBLE_MS + 1000 },
    );
    // The list was cached before the first connect, so it may have missed an event (UL-845).
    expect(queryClient.getQueryState(channelListKey)?.isInvalidated).toBe(true);
    // As good as read again, so the reconnect below is what has to mark it.
    queryClient.setQueryData(channelListKey, []);

    act(() => {
      transport.drop();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');

    stored.push(msg(3), msg(4));
    const releaseCatchUp = holdCatchUp();
    act(() => {
      transport.accept();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');

    act(() => {
      transport.message(msg(3));
    });
    await act(async () => {
      releaseCatchUp();
      await gate;
    });

    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    // The catch-up settled, but the banner holds its minimum display time (UL-479).
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');
    await waitFor(
      () => {
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
      },
      { timeout: SYNCING_MIN_VISIBLE_MS + 1000 },
    );

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(messagesQueryKey(CHANNEL))
      ?.pages[0];
    const seqs = page?.messages.map((message) => message.seq) ?? [];
    expect(seqs).toEqual(['1', '2', '3', '4']);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(queryClient.getQueryState(channelListKey)?.isInvalidated).toBe(true);

    // Opening a channel again on the live connection is not a reconnect: no syncing banner.
    unsubscribe();
    const reopened = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
    expect(getConnectionState()).toBe('connected');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    await waitFor(() => {
      expect(queryClient.getQueryState(messagesQueryKey(CHANNEL))?.isInvalidated).toBe(true);
    });
    expect(getConnectionState()).toBe('connected');

    reopened();
    unsubscribeAccess();
  });

  it('refetches active pages after reconnect so edits and deletes without new seqs are reflected', async () => {
    let stored: MessageResponse[] = [msg(1), msg(2)];
    let gate: Promise<void> = Promise.resolve();
    const holdCatchUp = () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    };

    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const url = new URL(request.url);
        const afterSeq = url.searchParams.get('afterSeq');
        if (afterSeq !== null) {
          await gate;
          return HttpResponse.json({
            messages: stored.filter((message) => BigInt(message.seq) > BigInt(afterSeq)),
            hasMore: false,
          });
        }
        return HttpResponse.json({ messages: stored.slice(-50), hasMore: false });
      }),
    );

    const transport = fakeSocket();
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const socket = getSocket();
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(messagesQueryKey(CHANNEL), feedData([...stored]));
    const channelListKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData(channelListKey, []);

    renderWithApi(createElement(MessagesProbe), { queryClient });
    renderWithIntl(<ConnectionBanner />);
    const unsubscribeAccess = subscribeToChannelAccess(queryClient, socket);
    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);

    act(() => {
      transport.accept();
    });
    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });

    act(() => {
      transport.drop();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');

    const edited = { ...msg(1), body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z' };
    const tombstone = {
      ...msg(2),
      body: '',
      version: 2,
      editedAt: null,
      deletedAt: '2026-11-18T13:00:00.000Z',
    };
    stored = [edited, tombstone];

    const releaseCatchUp = holdCatchUp();
    act(() => {
      transport.accept();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Syncing…');

    await act(async () => {
      releaseCatchUp();
      await gate;
    });

    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    await waitFor(
      () => {
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
      },
      { timeout: SYNCING_MIN_VISIBLE_MS + 1000 },
    );

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(messagesQueryKey(CHANNEL))
      ?.pages[0];
    expect(page?.messages).toEqual([edited, tombstone]);

    unsubscribe();
    unsubscribeAccess();
  });

  it.each([
    ['the newest page', null, 'connect'],
    ['a page of history', { beforeSeq: '3', endOffset: 0 }, 'connect'],
    ['a page of history', { beforeSeq: '3', endOffset: 0 }, 'focus'],
  ])(
    'hides %s when its catch-up fails, and shows the same rows after a good one (UL-1120): %j, %s',
    async (_name, pageParam, means) => {
      let isDown = false;
      const stored = [msg(1), msg(2), msg(3), msg(4)];
      server.use(
        http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
          if (isDown) return HttpResponse.json(null, { status: 503 });
          const { searchParams } = new URL(request.url);
          const before = BigInt(searchParams.get('beforeSeq') ?? 5);
          const after = BigInt(searchParams.get('afterSeq') ?? 0);
          const messages = stored.filter(({ seq }) => BigInt(seq) < before && BigInt(seq) > after);
          return HttpResponse.json({ messages, hasMore: false });
        }),
      );
      const transport = fakeSocket();
      vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
      const socket = getSocket();
      const queryClient = createQueryClient({ retry: false });
      const rows = pageParam === null ? stored : stored.slice(0, 2);
      const opened = {
        pages: [{ messages: rows, hasMore: false, offset: 0 }],
        pageParams: [pageParam],
      };
      queryClient.setQueryData(messagesQueryKey(CHANNEL), opened);
      const state = () => screen.getByTestId('state').textContent;
      renderWithApi(createElement(StateProbe), { queryClient });
      const unsubscribeAccess = subscribeToChannelAccess(queryClient, socket);
      const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
      const shownSeqs = () =>
        queryClient
          .getQueryData<InfiniteData<MessagesList200>>(messagesQueryKey(CHANNEL))
          ?.pages.flatMap((page) => page.messages.map(({ seq }) => seq));
      const reconnect = async () => {
        act(() => {
          transport.drop();
          transport.accept();
        });
        await waitFor(() => {
          expect(getConnectionState()).toBe('connected');
        });
        await waitFor(() => {
          expect(queryClient.isFetching()).toBe(0);
        });
      };
      await reconnect();
      // Scrolled there now: a channel that is opened starts at its newest page.
      act(() => {
        queryClient.setQueryData(messagesQueryKey(CHANNEL), opened);
      });
      // Nothing has been counted here, so its first catch-up has nothing to ask for but the rows.
      await reconnect();
      expect(state()).toBe('shown');
      isDown = true;
      await reconnect();
      await waitFor(() => {
        expect(state()).toBe('failed');
      });
      expect(shownSeqs()).toEqual(rows.map(({ seq }) => seq));
      isDown = false;
      if (means === 'connect') await reconnect();
      else {
        // The window is looked at again.
        act(() => {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        });
      }
      await waitFor(() => {
        expect(state()).toBe('shown');
      });
      expect(shownSeqs()).toEqual(rows.map(({ seq }) => seq));
      unsubscribe();
      unsubscribeAccess();
    },
  );

  it('asks only for what a page of history missed while all is well (UL-1120)', async () => {
    const asked: string[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        asked.push(new URL(request.url).searchParams.has('afterSeq') ? 'missed' : 'whole');
        return HttpResponse.json({ messages: [], hasMore: false });
      }),
    );
    const transport = fakeSocket();
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const socket = getSocket();
    const queryClient = createQueryClient({ retry: false });
    renderWithApi(createElement(StateProbe), { queryClient });
    // As in the app: the channel registers its catch-up before the listeners of the whole page.
    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
    const unsubscribeAccess = subscribeToChannelAccess(queryClient, socket);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    act(() => {
      queryClient.setQueryData(messagesQueryKey(CHANNEL), {
        pages: [{ messages: [msg(1), msg(2)], hasMore: false, offset: 0 }],
        pageParams: [{ beforeSeq: '3', endOffset: 0 }],
      });
      getNewMessagesStore(queryClient, CHANNEL).setState({ seenThrough: 4n });
    });
    asked.length = 0;
    act(() => {
      transport.accept();
    });
    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    expect(asked).toEqual(['missed']);
    expect(screen.getByTestId('state')).toHaveTextContent('shown');
    unsubscribeAccess();
    unsubscribe();
  });

  it('reads an open thread once while all is well (UL-1120)', async () => {
    const root = { ...msg(1), thread: { replyCount: 1, lastReplyAt: null, recentReplierIds: [] } };
    let asked = 0;
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages/:id/replies`, () => {
        asked += 1;
        const replies = [{ ...msg(2), parentId: root.id, threadSeq: 1 }];
        return HttpResponse.json({ root, replies, hasMore: false });
      }),
    );
    const transport = fakeSocket();
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const socket = getSocket();
    const queryClient = createQueryClient({ retry: false });
    renderWithApi(createElement(ThreadProbe, { rootId: root.id }), { queryClient });
    await waitFor(() => {
      expect(queryClient.getQueryData(threadQueryKey(CHANNEL, root.id))).toBeDefined();
    });
    // The thread's catch-up is registered first, as when its page mounts with the app.
    const unsubscribeAccess = subscribeToChannelAccess(queryClient, socket);
    asked = 0;
    act(() => {
      transport.accept();
    });
    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    expect(asked).toBe(1);
    unsubscribeAccess();
  });
});
