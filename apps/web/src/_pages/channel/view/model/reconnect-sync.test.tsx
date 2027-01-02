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
import { noteReactionChange } from './message-copies';
import { getNewMessagesStore } from './new-messages';
import { threadQueryKey, useThread, useThreadCatchUp } from './thread';
import { messagesQueryKey, subscribeToChannelMessages, useChannelMessages } from './messages';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

beforeEach(() => {
  resetConnectionStore();
  resetSocket();
});

const CHANNEL = '00000000-0000-7000-8000-000000000101';
const NOW = '2026-11-18T12:00:00.000Z';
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

  /**
   * A reader deep in the history and more than a page missed. Random rows are edited and deleted
   * meanwhile, also past what one request brings of a page.
   */
  it.each([
    // The last one: how many requests bring the rows back, and how many read a confirmed page again.
    ['a live page that the read pins', { sizes: [50], isPinned: false, asks: [2, 1], missed: 120 }],
    [
      'a live page pinned during the read',
      { sizes: [50], isPinned: false, asks: [2, 1], missed: 0 },
    ],
    [
      'a pinned page longer than one answer',
      { sizes: [70], isPinned: true, asks: [3, 1], missed: 120 },
    ],
    ['two pinned pages', { sizes: [50, 50], isPinned: true, asks: [4, 2], missed: 120 }],
  ])('brings no unread row of %s back (UL-1120)', async (_name, example) => {
    const { sizes, isPinned, asks, missed } = example;
    for (const seed of [1, 2, 3, 4]) {
      let random = seed * 7919;
      const below = (n: number) => {
        random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
        return (random >> 8) % n;
      };
      const size = sizes.reduce((sum, rows) => sum + rows, 0);
      const opened = Array.from({ length: size }, (_, index) => msg(index + 1));
      const stored = new Map(opened.map((message) => [message.seq, message]));
      let isDown = false;
      let asked = 0;
      let onRead: () => unknown = () => undefined;
      server.use(
        http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
          if (isDown) return HttpResponse.json(null, { status: 503 });
          const { searchParams } = new URL(request.url);
          if (!searchParams.has('afterSeq')) {
            asked += 1;
            onRead();
          }
          const limit = Number(searchParams.get('limit'));
          const after = searchParams.get('afterSeq');
          const before = BigInt(searchParams.get('beforeSeq') ?? 100_000);
          const rows = [...stored.values()].filter(
            ({ seq }) => BigInt(seq) < before && BigInt(seq) > BigInt(after ?? 0),
          );
          return HttpResponse.json({
            messages: after === null ? rows.slice(-limit) : rows.slice(0, limit),
            hasMore: rows.length > limit,
          });
        }),
      );
      const queryClient = createQueryClient({ retry: false });
      const queryKey = messagesQueryKey(CHANNEL);
      const pin = { beforeSeq: String(size + 1), endOffset: size };
      const pages = sizes.map((rows, index) => {
        const end = size - index * rows;
        return {
          messages: opened.slice(end - rows, end),
          hasMore: end > rows,
          offset: index * rows,
        };
      });
      const older = pages.slice(1).map(({ offset }) => ({
        beforeSeq: String(size - offset + 1),
        endOffset: offset,
      }));
      queryClient.setQueryData(queryKey, { pages, pageParams: [isPinned ? pin : null, ...older] });
      resetConnectionStore();
      resetSocket();
      const transport = fakeSocket();
      vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
      const unsubscribeAccess = subscribeToChannelAccess(queryClient, getSocket());
      const view = renderWithApi(createElement(StateProbe), { queryClient });
      await waitFor(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      getNewMessagesStore(queryClient, CHANNEL).setState({
        isReadingHistory: true,
        seenThrough: BigInt(size),
      });
      isDown = true;
      act(() => {
        transport.accept();
      });
      await act(() => queryClient.refetchQueries({ queryKey }));
      await waitFor(() => {
        expect(screen.getByTestId('state')).toHaveTextContent('failed');
      });

      const changed = Array.from({ length: 6 }, (_, index) => {
        const seq = index === 0 ? 1 : 1 + below(size);
        const change = index % 2 === 0 ? { body: 'edited' } : { body: '', deletedAt: NOW };
        const message = { ...msg(seq), ...change, version: 2 + index };
        stored.set(message.seq, message);
        return message.seq;
      });
      for (let seq = size + 1; seq <= size + missed; seq += 1) stored.set(String(seq), msg(seq));
      isDown = false;
      asked = 0;
      if (missed === 0) {
        onRead = () => {
          onRead = () => undefined;
          queryClient.setQueryData(queryKey, { pages, pageParams: [pin] });
        };
      }
      await act(() => queryClient.refetchQueries({ queryKey }));
      await waitFor(() => {
        expect(screen.getByTestId('state')).toHaveTextContent('shown');
      });
      expect(asked).toBe(asks[0]);
      const rows = queryClient
        .getQueryData<InfiniteData<MessagesList200>>(queryKey)!
        .pages.toReversed()
        .flatMap((page) => page.messages);
      // The reader's place has not moved.
      expect(rows.map(({ seq }) => seq)).toEqual(opened.map(({ seq }) => seq));
      for (const seq of changed) {
        expect(rows.find((row) => row.seq === seq)).toMatchObject(stored.get(seq)!);
      }
      asked = 0;
      await act(() => queryClient.refetchQueries({ queryKey }));
      expect(asked).toBe(asks[1]);
      view.unmount();
      unsubscribeAccess();
    }
  });

  /**
   * A pinned window of two pages, 1..3 and 4..6, hidden after a reconnect. A full read of it asks for
   * the first page, for every row by its number, then for the second page: `onAnswer` runs as each
   * answer leaves the server.
   */
  async function readHiddenWindow(
    stored: Map<string, MessageResponse>,
    onAnswer: (asked: number, queryClient: ReturnType<typeof createQueryClient>) => void,
  ) {
    let isDown = false;
    let asked = 0;
    const queryClient = createQueryClient({ retry: false });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        if (isDown) return HttpResponse.json(null, { status: 503 });
        const { searchParams } = new URL(request.url);
        if (searchParams.has('afterSeq'))
          return HttpResponse.json({ messages: [], hasMore: false });
        const before = BigInt(searchParams.get('beforeSeq') ?? 100);
        const limit = Number(searchParams.get('limit'));
        const rows = [...stored.values()].filter(({ seq }) => BigInt(seq) < before);
        const answer = { messages: rows.slice(-limit), hasMore: rows.length > limit };
        asked += 1;
        onAnswer(asked, queryClient);
        return HttpResponse.json(answer);
      }),
    );
    const queryKey = messagesQueryKey(CHANNEL);
    const opened = [...stored.values()];
    queryClient.setQueryData(queryKey, {
      pages: [
        { messages: opened.slice(3, 6), hasMore: true, offset: 3 },
        { messages: opened.slice(0, 3), hasMore: false, offset: 0 },
      ],
      pageParams: [
        { beforeSeq: '7', endOffset: 6, limit: 3 },
        { beforeSeq: '4', endOffset: 3 },
      ],
    });
    const transport = fakeSocket();
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const unsubscribeAccess = subscribeToChannelAccess(queryClient, getSocket());
    renderWithApi(createElement(StateProbe), { queryClient });
    isDown = true;
    act(() => {
      transport.accept();
    });
    await act(() => queryClient.refetchQueries({ queryKey }));
    await waitFor(() => {
      expect(screen.getByTestId('state')).toHaveTextContent('failed');
    });
    isDown = false;
    asked = 0;
    await act(() => queryClient.refetchQueries({ queryKey }));
    await waitFor(() => {
      expect(screen.getByTestId('state')).toHaveTextContent('shown');
    });
    unsubscribeAccess();
    const rows = queryClient
      .getQueryData<InfiniteData<MessagesList200>>(queryKey)!
      .pages.flatMap((page) => page.messages);
    return { asked, row: (seq: number) => rows.find((row) => row.seq === String(seq)) };
  }

  const withCount = (seq: number, count: number): MessageResponse => ({
    ...msg(seq),
    reactions: [{ emoji: '👍', count, mine: false }],
    thread: { replyCount: count, lastReplyAt: NOW, recentReplierIds: [] },
  });
  const six = (row = msg) =>
    new Map([1, 2, 3, 4, 5, 6].map((seq) => [String(seq), row(seq)] as const));

  it.each([
    // Row 5 is in the first answer, row 2 in the last one.
    ['after the page was read', 5, 1],
    ['after the rows were read by number', 2, 2],
  ])(
    'keeps the copy asked for last when its version is the same: changed %s (UL-1120)',
    async (_name, seq, changedAfter) => {
      const stored = six((n) => withCount(n, 1));
      const { asked, row } = await readHiddenWindow(stored, (answer, queryClient) => {
        if (answer !== changedAfter) return;
        // One more reaction is heard, and then another is missed.
        const reactions = [{ emoji: '👍', count: 2 }];
        noteReactionChange(queryClient, CHANNEL, { messageId: msg(seq).id, reactions });
        stored.set(String(seq), withCount(seq, 3));
      });
      expect(asked).toBe(3);
      expect(row(seq)?.thread?.replyCount).toBe(3);
      // Heard after the last request was sent, a count would be the newer one.
      expect(row(seq)?.reactions).toEqual([{ emoji: '👍', count: 3, mine: false }]);
    },
  );

  it('reads a hidden window only whole, and counts what it missed, when it is looked at again (UL-1128)', async () => {
    const stored = six((n) => withCount(n, 1));
    let isDown = false;
    const asked: string[] = [];
    const held: (() => void)[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        if (isDown) return HttpResponse.json(null, { status: 503 });
        const { searchParams } = new URL(request.url);
        const limit = Number(searchParams.get('limit'));
        const isMissed = searchParams.has('afterSeq');
        asked.push(isMissed ? 'missed' : String(limit));
        if (isMissed) return HttpResponse.json({ messages: [msg(7), msg(8)], hasMore: false });
        const before = BigInt(searchParams.get('beforeSeq') ?? 100);
        const rows = [...stored.values()].filter(({ seq }) => BigInt(seq) < before);
        const answer = { messages: rows.slice(-limit), hasMore: rows.length > limit };
        // The first answer about the rows by number leaves the server late, and with the count from
        // before one more reaction, whose event is missed.
        if (limit > 3 && held.length === 0) {
          stored.set('2', withCount(2, 5));
          await new Promise<void>((resolve) => held.push(resolve));
        }
        return HttpResponse.json(answer);
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    const queryKey = messagesQueryKey(CHANNEL);
    const opened = [...stored.values()];
    queryClient.setQueryData(queryKey, {
      pages: [
        { messages: opened.slice(3, 6), hasMore: true, offset: 3 },
        { messages: opened.slice(0, 3), hasMore: false, offset: 0 },
      ],
      pageParams: [
        { beforeSeq: '7', endOffset: 6, limit: 3 },
        { beforeSeq: '4', endOffset: 3, limit: 3 },
      ],
    });
    const counter = getNewMessagesStore(queryClient, CHANNEL);
    counter.setState({ seenThrough: 6n, isReadingHistory: true });
    const transport = fakeSocket();
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const unsubscribeAccess = subscribeToChannelAccess(queryClient, getSocket());
    renderWithApi(createElement(StateProbe), { queryClient });
    isDown = true;
    act(() => {
      transport.accept();
    });
    await act(() => queryClient.refetchQueries({ queryKey }));
    await waitFor(() => {
      expect(screen.getByTestId('state')).toHaveTextContent('failed');
    });
    isDown = false;
    asked.length = 0;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    const state = () => screen.getByTestId('state').textContent;
    await waitFor(() => {
      expect(held).toHaveLength(1);
    });
    // Everything else that was asked for has its answer.
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(counter.getState().count).toBe(2);
    held[0]!();
    await waitFor(() => {
      expect(state()).toBe('shown');
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    unsubscribeAccess();
    focusManager.setFocused(undefined);
    const row = queryClient
      .getQueryData<InfiniteData<MessagesList200>>(queryKey)!
      .pages.flatMap((page) => page.messages)
      .find(({ seq }) => seq === '2');
    expect(row?.reactions).toEqual([{ emoji: '👍', count: 5, mine: false }]);
    expect(row?.thread?.replyCount).toBe(5);
    // The missed messages are newer than the window: that answer changes none of its rows.
    expect(asked.toSorted()).toEqual(['3', '50', '50', 'missed']);
  });

  it('keeps the window it has read by number until the read has ended (UL-1120)', async () => {
    const stored = six();
    const { asked, row } = await readHiddenWindow(stored, (answer, queryClient) => {
      if (answer !== 3) return;
      // Another window would have rows that nobody has read.
      queryClient.setQueryData(messagesQueryKey(CHANNEL), {
        pages: [{ messages: [...six().values(), msg(7)], hasMore: false, offset: 0 }],
        pageParams: [{ beforeSeq: '8', endOffset: 7 }],
      });
    });
    expect(asked).toBe(3);
    expect(row(6)).toBeDefined();
    expect(row(7)).toBeUndefined();
  });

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
