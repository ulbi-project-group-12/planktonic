import type { InfiniteData } from '@tanstack/react-query';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import {
  FILE_READY_EVENT,
  MESSAGE_DELETED_EVENT,
  MESSAGE_NEW_EVENT,
  MESSAGE_UPDATED_EVENT,
  type MessageResponse,
} from '@app/contracts';
import {
  appendTaskToMessage,
  applyMessageChanges,
  applyFileReadyEvent,
  applyMessageDeletedEvent,
  applyMessageNewEvent,
  applyMessageUpdatedEvent,
  applyTaskCreatedEvent,
  applyTaskUpdatedEvent,
  catchUpChannelMessages,
  CHANNEL_MESSAGES_LIMIT,
  CHANNEL_MESSAGES_MAX_PAGES,
  removeOutgoingMessage,
  returnToLatestMessages,
  messagesQueryKey,
  SEND_TIMEOUT_MS,
  subscribeToChannelMessages,
  useChannelMessages,
  useEditMessage,
  useSendMessage,
  useDeleteMessage,
} from './messages';
import {
  addPendingChannelSend,
  failPendingChannelSend,
  resetComposerDrafts,
  usePendingChannelSends,
} from './composer-drafts';
import * as composerDrafts from './composer-drafts';
import { noteMessageChange, READ_CHANGES_LIMIT } from './message-copies';
import { getNewMessagesStore } from './new-messages';
import { applyReactionChangedEvent } from './reactions';
import {
  createQueryClient,
  type MessagesList200,
  messagesCreate,
  type AppSocket,
  useAuthMe,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi } from '@/shared/lib/testing';

const connectionMocks = vi.hoisted(() => {
  const tasks = new Set<() => Promise<void>>();
  return {
    tasks,
    registerCatchUp: vi.fn((task: () => Promise<void>) => {
      tasks.add(task);
      return () => {
        tasks.delete(task);
      };
    }),
    syncWith: vi.fn<(task: () => Promise<void>) => Promise<void>>(() => Promise.resolve()),
    runCatchUp: vi.fn<(task: () => Promise<void>) => Promise<void>>(() => Promise.resolve()),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    messagesCreate: vi.fn(original.messagesCreate),
    useAuthMe: vi.fn(
      () => ({ data: undefined }) as unknown as ReturnType<typeof original.useAuthMe>,
    ),
    registerCatchUp: connectionMocks.registerCatchUp,
    syncWith: connectionMocks.syncWith,
    runCatchUp: connectionMocks.runCatchUp,
  };
});

// Outgoing rows live in the module-level composer store: every test starts from a clean one.
beforeEach(() => {
  resetComposerDrafts();
  connectionMocks.tasks.clear();
  connectionMocks.registerCatchUp.mockClear();
  connectionMocks.syncWith.mockClear();
  connectionMocks.runCatchUp.mockClear();
});

/** Reads the backed-up outgoing rows of one channel through the same hook the feed uses. */
function pendingSendsProbe(channelId = CHANNEL) {
  return renderHook(() => usePendingChannelSends(channelId));
}

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';
const AUTHOR = '00000000-0000-7000-8000-000000000003';
const OTHER_AUTHOR = '00000000-0000-7000-8000-000000000004';

function msg(seq: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
  const n = String(seq).padStart(12, '0');
  return {
    id: `10000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId: CHANNEL,
    authorId: AUTHOR,
    clientMsgId: `20000000-0000-7000-8000-${n}`,
    body: `message ${String(seq)}`,
    createdAt: '2026-11-18T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    ...overrides,
  };
}

function queryKey(channelId = CHANNEL) {
  return messagesQueryKey(channelId);
}

function feedData(page: MessagesList200): InfiniteData<MessagesList200, null> {
  return { pages: [page], pageParams: [null] };
}

function fakeSocket(connected = false) {
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const socket = {
    connected,
    on: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return socket;
    }),
    off: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      listeners.get(event)?.delete(listener);
      return socket;
    }),
  } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
  const emit = (event: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  return {
    socket,
    fire(payload: unknown) {
      emit(MESSAGE_NEW_EVENT, payload);
    },
    fireUpdated(payload: unknown) {
      emit(MESSAGE_UPDATED_EVENT, payload);
    },
    fireDeleted(payload: unknown) {
      emit(MESSAGE_DELETED_EVENT, payload);
    },
    emit,
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

describe('applyMessageNewEvent', () => {
  describe('on a full page that the reader holds (UL-852)', () => {
    const seqs = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => from + index);
    function holdFullPage() {
      const queryClient = createQueryClient({ retry: false });
      const messages = seqs(1, CHANNEL_MESSAGES_LIMIT).map((seq) => msg(seq));
      queryClient.setQueryData(queryKey(), feedData({ messages, hasMore: true }));
      getNewMessagesStore(queryClient, CHANNEL).setState({ isHeld: true, isReadingHistory: true });
      const pages = () => {
        const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
        return data?.pages.map((page) => page.messages.map(({ seq }) => Number(seq)));
      };
      const arrive = (seq: number) => {
        applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) }, OTHER_AUTHOR);
      };
      return { queryClient, pages, arrive };
    }

    it('starts a page for the new messages, and drops no row', () => {
      const { queryClient, pages, arrive } = holdFullPage();
      arrive(51);
      arrive(52);
      expect(pages()).toEqual([[51, 52], seqs(1, 50)]);
      const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      // A refetch asks for the same rows again.
      expect(data?.pageParams).toEqual([null, { beforeSeq: '51', endOffset: 50 }]);

      // The pages stay when the reader lets go.
      getNewMessagesStore(queryClient, CHANNEL).setState({ isHeld: false });
      arrive(53);
      expect(pages()).toEqual([[51, 52, 53], seqs(1, 50)]);
    });

    it('starts no page while there is room on the one it has', () => {
      const queryClient = createQueryClient({ retry: false });
      const messages = seqs(1, CHANNEL_MESSAGES_LIMIT - 1).map((seq) => msg(seq));
      queryClient.setQueryData(queryKey(), feedData({ messages, hasMore: true }));
      getNewMessagesStore(queryClient, CHANNEL).setState({ isHeld: true });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(50) }, OTHER_AUTHOR);
      const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      expect(data?.pages.map((page) => page.messages.length)).toEqual([50]);
    });

    it('drops no row for a message that comes late', () => {
      const queryClient = createQueryClient({ retry: false });
      const messages = [...seqs(1, 49), 51].map((seq) => msg(seq));
      queryClient.setQueryData(queryKey(), feedData({ messages, hasMore: true }));
      getNewMessagesStore(queryClient, CHANNEL).setState({ isHeld: true });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(50) }, OTHER_AUTHOR);
      const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      expect(data?.pages.map((page) => page.messages.length)).toEqual([51]);
    });

    /** The channel on the server; the newest message changes with `newest`. */
    function serveNewest(server_: { newest: number }) {
      server.use(
        http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
          const params = new URL(request.url).searchParams;
          const limit = Number(params.get('limit') ?? CHANNEL_MESSAGES_LIMIT);
          const afterSeq = params.get('afterSeq');
          if (afterSeq !== null) {
            const from = Number(afterSeq) + 1;
            const to = Math.min(server_.newest, from + limit - 1);
            const messages = seqs(from, to).map((seq) => msg(seq));
            return HttpResponse.json({ messages, hasMore: to < server_.newest });
          }
          const beforeSeq = params.get('beforeSeq');
          const end = beforeSeq === null ? server_.newest : Number(beforeSeq) - 1;
          const start = Math.max(1, end - limit + 1);
          const messages = seqs(start, end).map((seq) => msg(seq));
          return HttpResponse.json({ messages, hasMore: start > 1 });
        }),
      );
    }

    it('says of each cut page but the first of the channel that older messages exist', () => {
      const queryClient = createQueryClient({ retry: false });
      const messages = seqs(1, 51).map((seq) => msg(seq));
      queryClient.setQueryData(queryKey(), feedData({ messages, hasMore: false }));
      getNewMessagesStore(queryClient, CHANNEL).setState({ isHeld: true });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(52) }, OTHER_AUTHOR);
      const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      expect(data?.pages.map((page) => page.hasMore)).toEqual([true, true, false]);
      expect(data?.pageParams).toHaveLength(3);
    });

    it('keeps every row of a page over the limit when it is read again', async () => {
      const queryClient = createQueryClient({ retry: false });
      const messages = [...seqs(1, 49), 51].map((seq) => msg(seq));
      queryClient.setQueryData(queryKey(), feedData({ messages, hasMore: false }));
      getNewMessagesStore(queryClient, CHANNEL).setState({ isHeld: true, isReadingHistory: true });
      const pages = () => {
        const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
        return data?.pages.map((page) => page.messages.map(({ seq }) => Number(seq)));
      };
      serveNewest({ newest: 52 });
      renderWithApi(createElement(MessagesProbe), { queryClient });
      await waitFor(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      act(() => {
        for (const seq of [50, 52]) {
          applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) }, OTHER_AUTHOR);
        }
      });
      expect(pages()).toEqual([[52], seqs(2, 51), [1]]);
      const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      expect(data?.pageParams).toEqual([
        null,
        { beforeSeq: '52', endOffset: 51 },
        { beforeSeq: '2', endOffset: 1 },
      ]);

      await act(() => queryClient.invalidateQueries({ queryKey: queryKey() }));
      expect(pages()).toEqual([[52], seqs(2, 51), [1]]);
    });

    it('goes to an own message only once the reader lets go of a page of history', () => {
      const { queryClient, pages } = holdFullPage();
      const store = getNewMessagesStore(queryClient, CHANNEL);
      const cached = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      queryClient.setQueryData(queryKey(), {
        ...cached,
        pageParams: [{ beforeSeq: '51', endOffset: 50, limit: 50 }],
      });
      store.setState({ seenThrough: 50n });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(51) }, OTHER_AUTHOR);
      expect(store.getState().count).toBe(1);

      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(52) }, AUTHOR);
      expect(pages()).toEqual([seqs(1, 50)]);
      expect(store.getState()).toMatchObject({ count: 1, returnsOnceFree: true });

      returnToLatestMessages(queryClient, CHANNEL);
      expect(pages()).toBeUndefined();
      expect(store.getState()).toMatchObject({ count: 0, returnsOnceFree: false });
    });

    it.each(Array.from({ length: 20 }, (_, seed) => seed + 1))(
      'keeps the rows under the reader, and has every message after it, in any order (%d)',
      async (seed) => {
        let state = seed * 7_919;
        const random = (below: number) => {
          state = (state * 48_271) % 2_147_483_647;
          return state % below;
        };
        const queryClient = createQueryClient({ retry: false });
        const channel = { newest: 50 };
        serveNewest(channel);
        const rows = () => {
          const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
          const pages = data?.pages.toReversed() ?? [];
          return pages.flatMap((page) => page.messages.map(({ seq }) => Number(seq)));
        };
        const store = getNewMessagesStore(queryClient, CHANNEL);
        renderWithApi(createElement(MessagesProbe), { queryClient });
        await waitFor(() => {
          expect(rows()).toEqual(seqs(1, 50));
        });
        store.setState({ seenThrough: 50n });
        const settled = async () => {
          await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
          await waitFor(() => {
            expect(queryClient.isFetching()).toBe(0);
          });
        };
        /** What the feed does as the reader lets go. */
        const letGo = () => {
          const { returnsOnceFree } = store.getState();
          store.setState({ isHeld: false, isReadingHistory: false });
          if (returnsOnceFree) returnToLatestMessages(queryClient, CHANNEL);
        };
        const late: number[] = [];
        let held = null as number[] | null;
        const log: string[] = [];
        const show = (seq: number, author: string) => {
          const arrived = msg(seq, { authorId: author });
          applyMessageNewEvent(queryClient, CHANNEL, { message: arrived }, AUTHOR);
        };
        const events: [string, () => void][] = [
          [
            'hold',
            () => {
              if (held) return;
              held = rows();
              store.setState({ isHeld: true, isReadingHistory: true });
            },
          ],
          [
            'let go',
            () => {
              if (held) letGo();
              held = null;
            },
          ],
          [
            'arrival',
            () => {
              channel.newest += 1;
              show(channel.newest, OTHER_AUTHOR);
            },
          ],
          [
            'own',
            () => {
              channel.newest += 1;
              show(channel.newest, AUTHOR);
            },
          ],
          [
            'one that will be late',
            () => {
              channel.newest += 1;
              late.push(channel.newest);
            },
          ],
          [
            'late',
            () => {
              const seq = late.shift();
              if (seq !== undefined) show(seq, OTHER_AUTHOR);
            },
          ],
          ['refresh', () => void queryClient.invalidateQueries({ queryKey: queryKey() })],
        ];
        for (let step = 0; step < 25; step += 1) {
          const [name, run] = events[random(events.length)]!;
          log.push(name);
          act(run);
          if (random(2) === 0) await settled();
          const story = `seed ${String(seed)}: ${log.join(', ')}`;
          const now = rows();
          expect(now, story).toEqual([...new Set(now)].sort((a, b) => a - b));
          if (held)
            expect(
              now.filter((seq) => held?.includes(seq)),
              story,
            ).toEqual(held);
        }
        act(letGo);
        act(() => {
          returnToLatestMessages(queryClient, CHANNEL);
        });
        await settled();
        const newest = channel.newest;
        expect(rows(), log.join(', ')).toEqual(seqs(Math.max(1, newest - 49), newest));
      },
    );

    it('keeps both pages when a refresh was under way', async () => {
      const { queryClient, pages, arrive } = holdFullPage();
      let newest = 50;
      let answer = () => {};
      let held: Promise<void> | undefined = new Promise((resolve) => {
        answer = resolve;
      });
      const asked: (string | null)[] = [];
      server.use(
        http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
          const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
          asked.push(beforeSeq);
          const end = beforeSeq === null ? newest : Number(beforeSeq) - 1;
          await held;
          const messages = seqs(Math.max(1, end - 49), end).map((seq) => msg(seq));
          return HttpResponse.json({ messages, hasMore: false });
        }),
      );
      renderWithApi(createElement(MessagesProbe), { queryClient });
      act(() => {
        void queryClient.invalidateQueries({ queryKey: queryKey() });
      });
      await waitFor(() => {
        expect(asked).toEqual([null]);
      });
      newest = 51;
      act(() => {
        arrive(51);
      });
      held = undefined;
      answer();
      await waitFor(() => {
        expect(asked).toEqual([null, null, '51']);
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(pages()).toEqual([[51], seqs(1, 50)]);
    });
  });

  it('appends a live message to the cached newest page, once for a repeated event', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    const first = { message: msg(2) };
    applyMessageNewEvent(queryClient, CHANNEL, first, AUTHOR);
    applyMessageNewEvent(queryClient, CHANNEL, first, AUTHOR);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('dedupes the POST copy and the live copy by clientMsgId even when ids differ', () => {
    const queryClient = createQueryClient({ retry: false });
    const fromPost = msg(2);
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [msg(1), fromPost], hasMore: false }),
    );
    const live = {
      ...fromPost,
      id: '10000000-0000-7000-8000-000000000099',
      body: 'canonical',
    };

    applyMessageNewEvent(queryClient, CHANNEL, { message: live }, AUTHOR);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toHaveLength(2);
    expect(page?.messages.at(-1)).toEqual(live);
  });

  it('removes the matching outgoing row when a live event confirms it', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: msg(2).body,
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) }, AUTHOR);
    });

    expect(probe.result.current).toHaveLength(0);
    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('does not confirm an outgoing row when the live message is from another author', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: msg(2).body,
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();

    act(() => {
      applyMessageNewEvent(
        queryClient,
        CHANNEL,
        { message: msg(2, { authorId: OTHER_AUTHOR }) },
        AUTHOR,
      );
    });

    expect(probe.result.current).toHaveLength(1);
    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
  });

  it('returns to the latest page when a live event confirms an own send in history view', () => {
    const queryClient = createQueryClient({ retry: false });
    // The live page was evicted: only an old history window is cached (UL-189).
    queryClient.setQueryData(queryKey(), {
      pages: [{ messages: [msg(1)], hasMore: true, offset: -100 }],
      pageParams: [{ beforeSeq: '51', endOffset: -100 }],
    });
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: msg(2).body,
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();

    // The POST answer was lost; the broadcast ACK is the only confirmation. The feed returns
    // to the latest page, but the outgoing row stays until the canonical copy actually appears
    // in the loaded window (UL-193: do not remove the reserve before the message is visible).
    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) }, AUTHOR);
    });

    expect(probe.result.current).toHaveLength(1);
    expect(queryClient.getQueryData(queryKey())).toBeUndefined();
  });

  it("keeps the history window when someone else's message arrives in history view", () => {
    const queryClient = createQueryClient({ retry: false });
    const historyWindow = {
      pages: [{ messages: [msg(1)], hasMore: true, offset: -100 }],
      pageParams: [{ beforeSeq: '51', endOffset: -100 }],
    };
    queryClient.setQueryData(queryKey(), historyWindow);

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) }, AUTHOR);
    });

    // A foreign live message never moves the reader out of the history window.
    expect(queryClient.getQueryData(queryKey())).toEqual(historyWindow);
  });

  it('keeps the history window when a pull request message arrives signed by the reader', () => {
    const queryClient = createQueryClient({ retry: false });
    const historyWindow = {
      pages: [{ messages: [msg(1)], hasMore: true, offset: -100 }],
      pageParams: [{ beforeSeq: '51', endOffset: -100 }],
    };
    queryClient.setQueryData(queryKey(), historyWindow);
    getNewMessagesStore(queryClient, CHANNEL).setState({ seenThrough: 1n });
    // The stand-in of a pull request message (UL-332) did not send it.
    const card = msg(2, {
      pullRequest: {
        number: 12,
        title: 'Add the launch checklist',
        url: 'https://github.com/acme/web/pull/12',
        authorLogin: 'octocat',
        state: 'OPEN',
        ciState: null,
        reviewState: null,
        reviewRequested: 0,
      },
    });

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: card }, AUTHOR);
    });

    expect(queryClient.getQueryData(queryKey())).toEqual(historyWindow);
  });

  it('pins the history of a scrolled-up reader when such a message would evict it', () => {
    const queryClient = createQueryClient({ retry: false });
    // Every page slot is taken and one more row splits the live page: the oldest page would drop.
    const rows = Array.from({ length: 2 * CHANNEL_MESSAGES_LIMIT - 1 }, (_, index) =>
      msg(101 + index),
    );
    const older = Array.from({ length: CHANNEL_MESSAGES_MAX_PAGES - 1 }, (_, index) => ({
      messages: [msg(100 - index)],
      hasMore: true,
    }));
    queryClient.setQueryData(queryKey(), {
      pages: [{ messages: rows, hasMore: true }, ...older],
      pageParams: [null, ...older.map((_, index) => ({ beforeSeq: String(101 - index) }))],
    });
    const store = getNewMessagesStore(queryClient, CHANNEL);
    store.setState({ seenThrough: 199n, isReadingHistory: true });
    const card = msg(200, {
      pullRequest: {
        number: 12,
        title: 'Add the launch checklist',
        url: 'https://github.com/acme/web/pull/12',
        authorLogin: 'octocat',
        state: 'OPEN',
        ciState: null,
        reviewState: null,
        reviewRequested: 0,
      },
    });

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: card }, AUTHOR);
    });

    expect(store.getState().count).toBe(1);
  });

  it('keeps the outgoing row visible when an own confirmed message is below the loaded boundary', () => {
    const queryClient = createQueryClient({ retry: false });
    // Newest page starts at seq 51 and an older page is loaded behind it, but pageParams[0] is
    // still null (not the explicit history view), so the boundary is preserved.
    queryClient.setQueryData(queryKey(), {
      pages: [
        { messages: [msg(51), msg(52)], hasMore: true },
        { messages: [msg(1)], hasMore: true, offset: -50 },
      ],
      pageParams: [null, { beforeSeq: '51', endOffset: 0 }],
    });
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(25).clientMsgId,
        body: msg(25).body,
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(25) }, AUTHOR);
    });

    // The outgoing row must stay until the canonical copy becomes visible; the feed returns to
    // the latest page so the message will be loaded and the row can be confirmed.
    expect(probe.result.current).toHaveLength(1);
    expect(queryClient.getQueryData(queryKey())).toBeUndefined();
  });

  it('keeps an own late confirmation on a full single newest page and confirms the row', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({
        messages: Array.from({ length: CHANNEL_MESSAGES_LIMIT }, (_, index) => msg(index + 2)),
        hasMore: false,
      }),
    );
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(1).clientMsgId,
        body: msg(1).body,
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(1) }, AUTHOR);
    });

    // The own seq=1 arrived after fifty newer messages: it is not trimmed off the full page (a
    // reset would load only seq 2..51 and leave the row "Sending" forever), so the row confirms.
    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]?.seq).toBe('1');
    expect(page?.messages).toHaveLength(CHANNEL_MESSAGES_LIMIT + 1);
    expect(page?.hasMore).toBe(true);
    expect(probe.result.current).toHaveLength(0);
  });

  it('still trims a foreign old message off a full single newest page', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({
        messages: Array.from({ length: CHANNEL_MESSAGES_LIMIT }, (_, index) => msg(index + 2)),
        hasMore: false,
      }),
    );

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(1) }, OTHER_AUTHOR);
    });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toHaveLength(CHANNEL_MESSAGES_LIMIT);
    expect(page?.messages[0]?.seq).toBe('2');
  });

  it('ignores other channels and invalid payloads', () => {
    const queryClient = createQueryClient({ retry: false });
    const original = { messages: [msg(1)], hasMore: false };
    queryClient.setQueryData(queryKey(), feedData(original));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageNewEvent(
      queryClient,
      CHANNEL,
      { message: msg(2, { channelId: OTHER_CHANNEL }) },
      AUTHOR,
    );
    applyMessageNewEvent(queryClient, CHANNEL, { nope: true }, AUTHOR);

    expect(queryClient.getQueryData(queryKey())).toEqual(feedData(original));
    warn.mockRestore();
  });

  it('catches up when a live seq shows that an event was lost', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const afterSeq = new URL(request.url).searchParams.get('afterSeq');
        if (afterSeq === '1') {
          return HttpResponse.json({ messages: [msg(2), msg(3)], hasMore: false });
        }
        return HttpResponse.json({ messages: [msg(1), msg(2), msg(3)], hasMore: false });
      }),
    );

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) }, AUTHOR);

    expect(connectionMocks.syncWith).toHaveBeenCalledTimes(1);
    const task = connectionMocks.syncWith.mock.calls[0]?.[0];
    await task?.();

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2', '3']);
  });
});

describe('catchUpChannelMessages in a pinned window', () => {
  it('keeps the furthest catch-up position when an earlier recovery answers late', async () => {
    const queryClient = createQueryClient({ retry: false });
    const rows = Array.from({ length: 50 }, (_, index) => msg(51 + index));
    queryClient.setQueryData(queryKey(), {
      pages: [{ messages: rows, hasMore: true, offset: 0 }],
      pageParams: [{ beforeSeq: '101', endOffset: 50, limit: 50 }],
    });
    const store = getNewMessagesStore(queryClient, CHANNEL);
    store.setState({ seenThrough: 100n, isReadingHistory: true });

    // Both recoveries read after 100. The first answer is held and holds fewer rows.
    const { promise: firstHeld, resolve: releaseFirst } = Promise.withResolvers<undefined>();
    let reads = 0;
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        expect(new URL(request.url).searchParams.get('afterSeq')).toBe('100');
        reads += 1;
        if (reads === 1) {
          await firstHeld;
          return HttpResponse.json({ messages: [msg(101)], hasMore: false });
        }
        return HttpResponse.json({ messages: [msg(101), msg(102), msg(103)], hasMore: false });
      }),
    );

    const first = catchUpChannelMessages(queryClient, CHANNEL);
    await waitFor(() => {
      expect(reads).toBe(1);
    });
    await catchUpChannelMessages(queryClient, CHANNEL);
    expect(store.getState().historyCursor).toEqual({ seenThrough: 100n, afterSeq: '103' });

    releaseFirst(undefined);
    await first;
    expect(store.getState().historyCursor).toEqual({ seenThrough: 100n, afterSeq: '103' });
    expect(store.getState().count).toBe(3);
  });
});

function updated(overrides: Partial<MessageResponse> = {}): MessageResponse {
  return msg(1, { body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z', ...overrides });
}

function deleted(overrides: Partial<MessageResponse> = {}): MessageResponse {
  return msg(1, {
    body: '',
    version: 2,
    editedAt: null,
    deletedAt: '2026-11-18T13:00:00.000Z',
    ...overrides,
  });
}

describe('the tombstone of a pull request message (UL-332)', () => {
  const pullRequest = {
    number: 12,
    title: 'Add the launch checklist',
    url: 'https://github.com/acme/web/pull/12',
    authorLogin: 'octocat',
    state: 'OPEN' as const,
    ciState: null,
    reviewState: null,
    reviewRequested: 0,
  };

  it('keeps the pull request of the cached copy, so the row stays signed by GitHub', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [msg(1, { pullRequest })], hasMore: false }),
    );

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]).toEqual({ ...deleted(), pullRequest });
  });

  it('drops the card when an update comes without the pull request', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [msg(1, { pullRequest })], hasMore: false }),
    );

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]).toEqual(updated());
  });
});

describe('applyFileReadyEvent (UL-268)', () => {
  const FILE = '30000000-0000-7000-8000-000000000001';
  const OTHER_FILE = '30000000-0000-7000-8000-000000000002';
  const pending = (fileId: string) => ({
    fileId,
    name: 'chart.png',
    mime: 'image/png',
    size: 1000,
    status: 'PENDING' as const,
    width: null,
    height: null,
  });
  const withImages = () => msg(2, { attachments: [pending(FILE), pending(OTHER_FILE)] });
  const event = (overrides: Record<string, unknown> = {}) => ({
    channelId: CHANNEL,
    messageId: msg(2).id,
    fileId: FILE,
    status: 'READY',
    width: 900,
    height: 1600,
    ...overrides,
  });

  it('sets that attachment READY with its size, in place, and records the file', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [msg(1), withImages()], hasMore: false }),
    );

    applyFileReadyEvent(queryClient, CHANNEL, event());

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]).toEqual(msg(1));
    expect(page?.messages[1]?.attachments).toEqual([
      { ...pending(FILE), status: 'READY', width: 900, height: 1600 },
      pending(OTHER_FILE),
    ]);
    expect(queryClient.getQueryData(['files', 'settled', FILE])).toEqual({
      status: 'READY',
      width: 900,
      height: 1600,
    });
  });

  it('records the file even when its row is not cached yet (event before message:new)', () => {
    const queryClient = createQueryClient({ retry: false });
    const before = feedData({ messages: [msg(1)], hasMore: false });
    queryClient.setQueryData(queryKey(), before);

    applyFileReadyEvent(queryClient, CHANNEL, event());

    expect(queryClient.getQueryData(queryKey())).toBe(before);
    expect(queryClient.getQueryData(['files', 'settled', FILE])).toEqual({
      status: 'READY',
      width: 900,
      height: 1600,
    });
  });

  it('sets a rejected image REJECTED, so it shows as unavailable instead of spinning', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [withImages()], hasMore: false }));

    applyFileReadyEvent(queryClient, CHANNEL, {
      channelId: CHANNEL,
      messageId: msg(2).id,
      fileId: FILE,
      status: 'REJECTED',
    });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]?.attachments).toEqual([
      { ...pending(FILE), status: 'REJECTED' },
      pending(OTHER_FILE),
    ]);
  });

  it('ignores another channel and an invalid payload', () => {
    const queryClient = createQueryClient({ retry: false });
    const before = feedData({ messages: [withImages()], hasMore: false });
    queryClient.setQueryData(queryKey(), before);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyFileReadyEvent(queryClient, CHANNEL, event({ channelId: OTHER_CHANNEL }));
    applyFileReadyEvent(queryClient, CHANNEL, event({ width: 0 }));

    expect(queryClient.getQueryData(queryKey())).toBe(before);
    expect(queryClient.getQueryData(['files', 'settled', FILE])).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('is delivered through the channel subscription and removed with it', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [withImages()], hasMore: false }));
    const { socket, emit, listenerCount } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
    expect(socket.on).toHaveBeenCalledWith(FILE_READY_EVENT, expect.any(Function));
    emit(FILE_READY_EVENT, event());
    unsubscribe();

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]?.attachments?.[0]).toMatchObject({ status: 'READY', width: 900 });
    expect(listenerCount()).toBe(0);
  });
});

describe('applyMessageUpdatedEvent', () => {
  it('replaces the message on the newest page without an extra GET', () => {
    const queryClient = createQueryClient({ retry: false });
    const [a, b] = [msg(1), msg(2)];
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: true }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([updated(), b]);
    expect(page?.hasMore).toBe(true);
    warn.mockRestore();
  });

  it('replaces the message on a history page and leaves the rest untouched', () => {
    const queryClient = createQueryClient({ retry: false });
    const history = {
      pages: [
        { messages: [msg(3)], hasMore: true },
        { messages: [msg(1), msg(2)], hasMore: true, offset: -2 },
      ],
      pageParams: [null, { beforeSeq: '3', endOffset: -2 }],
    };
    queryClient.setQueryData(queryKey(), history);

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    const data =
      queryClient.getQueryData<InfiniteData<MessagesList200 & { offset?: number }>>(queryKey());
    expect(data?.pages[0]?.messages).toEqual([msg(3)]);
    expect(data?.pages[1]?.messages).toEqual([updated(), msg(2)]);
    expect(data?.pageParams).toEqual(history.pageParams);
  });

  it('keeps a later edit and ignores an older one', () => {
    const queryClient = createQueryClient({ retry: false });
    const newer = updated({ body: 'newer edit', version: 3 });
    queryClient.setQueryData(queryKey(), feedData({ messages: [newer, msg(2)], hasMore: false }));

    applyMessageUpdatedEvent(queryClient, CHANNEL, {
      message: updated({ body: 'older', version: 2 }),
    });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]).toEqual(newer);
  });

  it('keeps a tombstone and ignores an edit that arrived after the delete', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [deleted(), msg(2)], hasMore: false }),
    );

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]).toEqual(deleted());
  });

  it('leaves the cache unchanged for an unknown id, another channel or an invalid payload', () => {
    const queryClient = createQueryClient({ retry: false });
    const original = feedData({ messages: [msg(1), msg(2)], hasMore: false });
    queryClient.setQueryData(queryKey(), original);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated({ id: msg(99).id }) });
    applyMessageUpdatedEvent(queryClient, CHANNEL, {
      message: updated({ channelId: OTHER_CHANNEL }),
    });
    applyMessageUpdatedEvent(queryClient, CHANNEL, { nope: true });

    expect(queryClient.getQueryData(queryKey())).toEqual(original);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('does not start a catch-up or a refetch', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    expect(connectionMocks.syncWith).not.toHaveBeenCalled();
    expect(connectionMocks.runCatchUp).not.toHaveBeenCalled();
  });

  it('applies a repeated update event idempotently', () => {
    const queryClient = createQueryClient({ retry: false });
    const [a, b] = [msg(1), msg(2)];
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: false }));

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });
    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([updated(), b]);
  });
});

describe('applyMessageDeletedEvent', () => {
  it('replaces the message with its tombstone on the newest page without an extra GET', () => {
    const queryClient = createQueryClient({ retry: false });
    const [a, b] = [msg(1), msg(2)];
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: true }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([deleted(), b]);
    expect(page?.hasMore).toBe(true);
    warn.mockRestore();
  });

  it('replaces the message with its tombstone on a history page and leaves the rest untouched', () => {
    const queryClient = createQueryClient({ retry: false });
    const history = {
      pages: [
        { messages: [msg(3)], hasMore: true },
        { messages: [msg(1), msg(2)], hasMore: true, offset: -2 },
      ],
      pageParams: [null, { beforeSeq: '3', endOffset: -2 }],
    };
    queryClient.setQueryData(queryKey(), history);

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });

    const data =
      queryClient.getQueryData<InfiniteData<MessagesList200 & { offset?: number }>>(queryKey());
    expect(data?.pages[0]?.messages).toEqual([msg(3)]);
    expect(data?.pages[1]?.messages).toEqual([deleted(), msg(2)]);
    expect(data?.pageParams).toEqual(history.pageParams);
  });

  it('keeps the tombstone when the delete event is repeated', () => {
    const queryClient = createQueryClient({ retry: false });
    const [a, b] = [msg(1), msg(2)];
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: false }));

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });
    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([deleted(), b]);
  });

  it('ignores a stale live copy that arrives after the tombstone', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [deleted(), msg(2)], hasMore: false }),
    );

    applyMessageDeletedEvent(queryClient, CHANNEL, {
      message: msg(1, { version: 1 }),
    });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]).toEqual(deleted());
  });

  it('leaves the cache unchanged for an unknown id, another channel or an invalid payload', () => {
    const queryClient = createQueryClient({ retry: false });
    const original = feedData({ messages: [msg(1), msg(2)], hasMore: false });
    queryClient.setQueryData(queryKey(), original);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted({ id: msg(99).id }) });
    applyMessageDeletedEvent(queryClient, CHANNEL, {
      message: deleted({ channelId: OTHER_CHANNEL }),
    });
    applyMessageDeletedEvent(queryClient, CHANNEL, { nope: true });

    expect(queryClient.getQueryData(queryKey())).toEqual(original);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('does not start a catch-up or a refetch', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });

    expect(connectionMocks.syncWith).not.toHaveBeenCalled();
    expect(connectionMocks.runCatchUp).not.toHaveBeenCalled();
  });
});

function MessagesProbe({
  observe,
  currentUserId = AUTHOR,
}: {
  observe?: (feed: ReturnType<typeof useChannelMessages>) => void;
  currentUserId?: string;
}) {
  const feed = useChannelMessages(CHANNEL, currentUserId);
  observe?.(feed);
  return null;
}

describe('useChannelMessages', () => {
  it('evicts the live page at the limit and reloads the latest page on return', async () => {
    const queryClient = createQueryClient({ retry: false });
    let newest = CHANNEL_MESSAGES_LIMIT * (CHANNEL_MESSAGES_MAX_PAGES + 3);
    const reads = vi.fn();
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        reads(beforeSeq);
        const end = beforeSeq === null ? newest : Number(beforeSeq) - 1;
        const start = Math.max(1, end - CHANNEL_MESSAGES_LIMIT + 1);
        return HttpResponse.json({
          messages: Array.from({ length: end - start + 1 }, (_, index) => msg(start + index)),
          hasMore: start > 1,
        });
      }),
    );

    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.hasNextPage).toBe(true);
    });

    for (let index = 0; index <= CHANNEL_MESSAGES_MAX_PAGES; index += 1) {
      await act(async () => {
        await feed?.fetchNextPage();
      });
    }
    const cached = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    expect(cached?.pages).toHaveLength(CHANNEL_MESSAGES_MAX_PAGES);
    await waitFor(() => {
      expect(feed?.data?.offset).toBe(-(CHANNEL_MESSAGES_MAX_PAGES + 1) * CHANNEL_MESSAGES_LIMIT);
    });
    expect(feed?.data?.isViewingHistory).toBe(true);
    expect(feed?.data?.messages.at(-1)?.seq).toBe(String(newest - 2 * CHANNEL_MESSAGES_LIMIT));

    newest += 1;
    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(newest) }, AUTHOR);
    });
    expect(queryClient.getQueryData(queryKey())).toBe(cached);

    act(() => {
      returnToLatestMessages(queryClient, CHANNEL);
    });
    await waitFor(() => {
      expect(feed?.data?.messages.at(-1)?.seq).toBe(String(newest));
    });
    expect(reads).toHaveBeenLastCalledWith(null);
    expect(feed?.data?.isViewingHistory).toBe(false);
    expect(queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages).toHaveLength(
      1,
    );
  });

  it('keeps a cached tombstone when a refetch brings back the stale live row (UL-196)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const deleted = msg(2, { body: '', version: 2, deletedAt: '2026-11-18T12:00:00.000Z' });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1), deleted], hasMore: false }));
    const reads = vi.fn(() => HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false }));
    server.use(http.get(`*/api/channels/${CHANNEL}/messages`, reads));

    renderWithApi(createElement(MessagesProbe), { queryClient });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKey() });
    });
    expect(reads).toHaveBeenCalled();

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([msg(1), deleted]);
  });

  it('uses the oldest seq as a cursor and preserves live messages during history loading', async () => {
    const queryClient = createQueryClient({ retry: false });
    const latest = Array.from({ length: 50 }, (_, index) => msg(index + 3));
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readHistory = vi.fn();
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const before = new URL(request.url).searchParams.get('beforeSeq');
        if (before === null) return HttpResponse.json({ messages: latest, hasMore: true });
        readHistory(before);
        await gate;
        return HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false });
      }),
    );

    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.hasNextPage).toBe(true);
    });

    const loading = feed?.fetchNextPage();
    try {
      await waitFor(() => {
        expect(readHistory).toHaveBeenCalledExactlyOnceWith('3');
      });
      act(() => {
        applyMessageNewEvent(queryClient, CHANNEL, { message: msg(53) }, AUTHOR);
      });
    } finally {
      release();
    }
    await loading;

    await waitFor(() => {
      expect(feed?.data?.messages.map((message) => message.seq)).toEqual(
        Array.from({ length: 53 }, (_, index) => String(index + 1)),
      );
    });
    expect(feed?.hasNextPage).toBe(false);

    act(() => {
      for (let seq = 54; seq <= 102; seq += 1) {
        applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) }, AUTHOR);
      }
    });
    await waitFor(() => {
      expect(feed?.data?.messages.map((message) => message.seq)).toEqual(
        Array.from({ length: 102 }, (_, index) => String(index + 1)),
      );
    });
    const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    expect(data?.pages.map((page) => page.messages.length)).toEqual([50, 50, 2]);
    expect(feed?.data?.offset).toBe(-2);
  });

  describe('a message that changes while its page is on its way (UL-897)', () => {
    const deleted = msg(1, { body: '', version: 2, deletedAt: '2026-11-18T12:00:00.000Z' });
    const cachedRow = (queryClient: ReturnType<typeof createQueryClient>) =>
      queryClient
        .getQueryData<InfiniteData<MessagesList200>>(queryKey())
        ?.pages.flatMap((page) => page.messages)
        .find((message) => message.id === deleted.id);

    it('is not brought back by an older page', async () => {
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(queryKey(), feedData({ messages: [msg(2)], hasMore: true }));
      let feed: ReturnType<typeof useChannelMessages> | undefined;
      renderWithApi(
        createElement(MessagesProbe, {
          observe: (result: ReturnType<typeof useChannelMessages>) => {
            feed = { ...result };
          },
        }),
        { queryClient },
      );
      const held = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
      server.use(http.get(`*/api/channels/${CHANNEL}/messages`, held.handler));
      const loading = feed?.fetchNextPage();
      await held.asked;
      act(() => {
        applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted });
      });
      held.answer();
      await act(async () => {
        await loading;
      });

      expect(cachedRow(queryClient)).toEqual(deleted);
    });

    // The version stays the same with a reaction; every load is in `reaction-loads.test.ts` (UL-903).
    it('has the reaction that came while an older page was bringing it', async () => {
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(queryKey(), feedData({ messages: [msg(2)], hasMore: true }));
      const { result } = renderHook(() => useChannelMessages(CHANNEL, AUTHOR), {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      });
      const held = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
      server.use(http.get(`*/api/channels/${CHANNEL}/messages`, held.handler));
      const loading = result.current.fetchNextPage();
      await held.asked;
      const chip = { emoji: '👍', count: 1 };
      applyReactionChangedEvent(
        queryClient,
        CHANNEL,
        {
          channelId: CHANNEL,
          messageId: msg(1).id,
          emoji: chip.emoji,
          actorId: OTHER_AUTHOR,
          added: true,
          actorReacted: true,
          reactions: [chip],
        },
        AUTHOR,
      );
      held.answer();
      await act(() => loading);

      expect(cachedRow(queryClient)?.reactions).toEqual([{ ...chip, mine: false }]);
    });

    it('is not brought back by the first read, which the answer to a delete does not stop', async () => {
      const queryClient = createQueryClient({ retry: false });
      const held = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
      server.use(
        http.get(`*/api/channels/${CHANNEL}/messages`, held.handler),
        http.delete(`*/api/channels/${CHANNEL}/messages/${deleted.id}`, () =>
          HttpResponse.json(deleted),
        ),
      );
      const { result } = renderHook(
        () => {
          useChannelMessages(CHANNEL, AUTHOR);
          return useDeleteMessage();
        },
        {
          wrapper: ({ children }) =>
            createElement(QueryClientProvider, { client: queryClient }, children),
        },
      );
      await held.asked;
      await act(() => result.current.mutateAsync({ channelId: CHANNEL, messageId: deleted.id }));
      held.answer();

      await waitFor(() => {
        expect(cachedRow(queryClient)).toEqual(deleted);
      });
    });

    it('is not brought back by a catch-up', async () => {
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
      const late = msg(2, { body: '', version: 2, deletedAt: deleted.deletedAt });
      const held = holdAnswer(() => HttpResponse.json({ messages: [msg(2)], hasMore: false }));
      server.use(http.get(`*/api/channels/${CHANNEL}/messages`, held.handler));
      const caughtUp = catchUpChannelMessages(queryClient, CHANNEL);
      await held.asked;
      applyMessageDeletedEvent(queryClient, CHANNEL, { message: late });
      held.answer();
      await caughtUp;

      expect(
        queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0]?.messages[1],
      ).toEqual(late);
    });

    it('is not brought back by a catch-up during which more changed than it remembers', async () => {
      const queryClient = createQueryClient({ retry: false });
      const cached = feedData({ messages: [msg(1)], hasMore: false });
      queryClient.setQueryData(queryKey(), cached);
      const held = holdAnswer(() => HttpResponse.json({ messages: [msg(2)], hasMore: false }));
      server.use(http.get(`*/api/channels/${CHANNEL}/messages`, held.handler));
      const caughtUp = catchUpChannelMessages(queryClient, CHANNEL);
      await held.asked;
      applyMessageDeletedEvent(queryClient, CHANNEL, {
        message: msg(2, { body: '', version: 2, deletedAt: deleted.deletedAt }),
      });
      for (let n = 0; n < READ_CHANGES_LIMIT; n += 1) {
        noteMessageChange(queryClient, CHANNEL, msg(1000 + n));
      }
      held.answer();
      await caughtUp;

      expect(queryClient.getQueryData(queryKey())).toBe(cached);
      // The feed is read again instead.
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });

    it.each([
      { read: 'an older page', cached: [msg(2)] },
      { read: 'the first read', cached: undefined },
    ])(
      'is not brought back by $read during which more changed than it remembers',
      async ({ cached }) => {
        const queryClient = createQueryClient({ retry: false });
        if (cached) {
          queryClient.setQueryData(queryKey(), feedData({ messages: cached, hasMore: true }));
        }
        const held = holdAnswer(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
        server.use(http.get(`*/api/channels/${CHANNEL}/messages`, held.handler));
        const { result } = renderHook(() => useChannelMessages(CHANNEL, AUTHOR), {
          wrapper: ({ children }) =>
            createElement(QueryClientProvider, { client: queryClient }, children),
        });
        if (cached) void result.current.fetchNextPage();
        await held.asked;
        applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted });
        for (let n = 0; n < READ_CHANGES_LIMIT; n += 1) {
          noteMessageChange(queryClient, CHANNEL, msg(1000 + n));
        }
        server.use(
          http.get(
            `*/api/channels/${CHANNEL}/messages`,
            () => new HttpResponse(null, { status: 500 }),
          ),
        );
        held.answer();

        await waitFor(() => {
          expect(result.current.fetchStatus).toBe('idle');
          expect(result.current.failureReason).toMatchObject({ status: 500 });
        });
        const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
        expect(data?.pages.flatMap((page) => page.messages)).toEqual(cached);
      },
    );
  });

  it('fills a live seq gap without dropping the loaded history', async () => {
    const queryClient = createQueryClient({ retry: false });
    const range = (start: number, end: number) =>
      Array.from({ length: end - start + 1 }, (_, index) => msg(start + index));
    queryClient.setQueryData(queryKey(), {
      pages: [
        { messages: range(101, 150), hasMore: true },
        { messages: range(51, 100), hasMore: true, offset: -50 },
      ],
      pageParams: [null, { beforeSeq: '101', endOffset: 0 }],
    });
    const reads = vi.fn();
    const requested: string[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const url = new URL(request.url);
        requested.push(url.search);
        const beforeSeq = url.searchParams.get('beforeSeq');
        const afterSeq = url.searchParams.get('afterSeq');
        reads(beforeSeq);
        if (afterSeq !== null) {
          return HttpResponse.json({
            messages: range(Number(afterSeq) + 1, 202),
            hasMore: false,
          });
        }
        const end = beforeSeq === null ? 202 : Number(beforeSeq) - 1;
        return HttpResponse.json({ messages: range(end - 49, end), hasMore: true });
      }),
    );
    renderWithApi(createElement(MessagesProbe), { queryClient });

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(202) }, AUTHOR);
    });

    expect(connectionMocks.syncWith).toHaveBeenCalledTimes(1);
    const task = connectionMocks.syncWith.mock.calls[0]?.[0];
    expect(task).toBeDefined();
    await task?.();

    await waitFor(() => {
      const feed = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      const seqs =
        feed?.pages
          .toReversed()
          .flatMap((page) => page.messages)
          .map((message) => Number(message.seq)) ?? [];
      expect(seqs).toContain(151);
      expect(seqs).toContain(202);
    });

    const feed = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    const seqs =
      feed?.pages
        .toReversed()
        .flatMap((page) => page.messages)
        .map((message) => Number(message.seq)) ?? [];
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual(expect.arrayContaining([51, 100, 151, 152, 202]));
    expect(
      requested.some((query) => {
        const params = new URLSearchParams(query);
        return params.get('afterSeq') === '150' && params.get('limit') === '100';
      }),
    ).toBe(true);

    const readCount = reads.mock.calls.length;
    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(203) }, AUTHOR);
    });
    expect(queryClient.getQueryState(queryKey())?.fetchStatus).toBe('idle');
    expect(reads).toHaveBeenCalledTimes(readCount);
    expect(connectionMocks.syncWith).toHaveBeenCalledTimes(1);
  });

  it('keeps a tombstone in an older page when a multi-page refetch reads the stale row', async () => {
    const queryClient = createQueryClient({ retry: false });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        const end = beforeSeq === null ? 150 : Number(beforeSeq) - 1;
        const start = end - CHANNEL_MESSAGES_LIMIT + 1;
        return HttpResponse.json({
          messages: Array.from({ length: CHANNEL_MESSAGES_LIMIT }, (_, index) =>
            msg(start + index),
          ),
          hasMore: true,
        });
      }),
    );
    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.hasNextPage).toBe(true);
    });
    await act(async () => {
      await feed?.fetchNextPage();
    });
    const deleted = msg(60, { body: '', version: 2, deletedAt: '2026-11-18T12:00:00.000Z' });
    queryClient.setQueryData<InfiniteData<MessagesList200>>(queryKey(), (current) =>
      current
        ? {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              messages: page.messages.map((m) => (m.id === deleted.id ? deleted : m)),
            })),
          }
        : current,
    );

    await act(async () => {
      await queryClient.refetchQueries({ queryKey: queryKey() });
    });

    const cached = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    expect(cached?.pages).toHaveLength(2);
    const row = cached?.pages.flatMap((page) => page.messages).find((m) => m.seq === '60');
    expect(row).toEqual(deleted);
  });

  it('keeps every live message that split the live page while a refetch was in flight', async () => {
    const queryClient = createQueryClient({ retry: false });
    const range = (start: number, end: number) =>
      Array.from({ length: end - start + 1 }, (_, index) => String(start + index));
    let hold = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const historyRead = vi.fn();
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        const end = beforeSeq === null ? 150 : Number(beforeSeq) - 1;
        if (beforeSeq !== null && hold) {
          historyRead(beforeSeq);
          await gate;
        }
        return HttpResponse.json({
          messages: range(end - CHANNEL_MESSAGES_LIMIT + 1, end).map((seq) => msg(Number(seq))),
          hasMore: true,
        });
      }),
    );
    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.hasNextPage).toBe(true);
    });
    await act(async () => {
      await feed?.fetchNextPage();
    });

    hold = true;
    const refetch = queryClient.refetchQueries({ queryKey: queryKey() });
    try {
      await waitFor(() => {
        expect(historyRead).toHaveBeenCalledOnce();
      });
      // Two splits of the live page while the history page of the refresh is still in flight.
      act(() => {
        for (let seq = 151; seq <= 250; seq += 1) {
          applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) }, AUTHOR);
        }
      });
      expect(
        queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages,
      ).toHaveLength(4);
    } finally {
      release();
    }
    await refetch;

    const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    expect(data?.pages.toReversed().flatMap((page) => page.messages.map((m) => m.seq))).toEqual(
      range(51, 250),
    );
    expect(data?.pages).toHaveLength(data?.pageParams.length ?? -1);
    expect(feed?.data?.isViewingHistory).toBe(false);
  });

  it('keeps the history page just read when live messages split the live page meanwhile', async () => {
    const queryClient = createQueryClient({ retry: false });
    const newest = CHANNEL_MESSAGES_LIMIT * (CHANNEL_MESSAGES_MAX_PAGES + 2);
    let hold = false;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        if (beforeSeq !== null && hold) await gate;
        const end = beforeSeq === null ? newest : Number(beforeSeq) - 1;
        const start = Math.max(1, end - CHANNEL_MESSAGES_LIMIT + 1);
        return HttpResponse.json({
          messages: Array.from({ length: end - start + 1 }, (_, index) => msg(start + index)),
          hasMore: start > 1,
        });
      }),
    );
    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.hasNextPage).toBe(true);
    });
    for (let index = 1; index < CHANNEL_MESSAGES_MAX_PAGES - 1; index += 1) {
      await act(async () => {
        await feed?.fetchNextPage();
      });
    }
    expect(queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages).toHaveLength(
      CHANNEL_MESSAGES_MAX_PAGES - 1,
    );
    // The oldest page read so far starts here; the tenth page ends right below it.
    const requestedEnd = newest - (CHANNEL_MESSAGES_MAX_PAGES - 1) * CHANNEL_MESSAGES_LIMIT;

    hold = true;
    let loading: Promise<unknown> | undefined;
    try {
      act(() => {
        loading = feed?.fetchNextPage();
      });
      await waitFor(() => {
        expect(queryClient.getQueryState(queryKey())?.fetchMeta?.fetchMore?.direction).toBe(
          'forward',
        );
      });
      act(() => {
        for (let seq = newest + 1; seq <= newest + CHANNEL_MESSAGES_LIMIT; seq += 1) {
          applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) }, AUTHOR);
        }
      });
    } finally {
      release();
    }
    await act(async () => {
      await loading;
    });

    const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    expect(data?.pages).toHaveLength(CHANNEL_MESSAGES_MAX_PAGES);
    expect(data?.pageParams).toHaveLength(CHANNEL_MESSAGES_MAX_PAGES);
    expect(data?.pages.at(-1)?.messages.map((message) => message.seq)).toEqual(
      Array.from({ length: CHANNEL_MESSAGES_LIMIT }, (_, index) =>
        String(requestedEnd - CHANNEL_MESSAGES_LIMIT + 1 + index),
      ),
    );
    await waitFor(() => {
      expect(feed?.data?.isViewingHistory).toBe(true);
    });
    expect(feed?.data?.messages.at(-1)?.seq).toBe(String(newest));
  });

  it('keeps a live message that arrives while a refetch is in flight', async () => {
    const queryClient = createQueryClient({ retry: false });
    const stalePage = { messages: [msg(1), msg(2)], hasMore: false };
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async () => {
        calls += 1;
        if (calls > 1) await gate;
        return HttpResponse.json(stalePage);
      }),
    );

    renderWithApi(createElement(MessagesProbe), { queryClient });
    await waitFor(() => {
      expect(queryClient.getQueryData(queryKey())).toEqual(feedData(stalePage));
    });
    expect(calls).toBe(1);

    const refetch = queryClient.refetchQueries({ queryKey: queryKey() });
    try {
      await waitFor(() => {
        expect(calls).toBe(2);
      });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) }, AUTHOR);
      expect(
        queryClient
          .getQueryData<InfiniteData<MessagesList200>>(queryKey())
          ?.pages[0]?.messages.map((message) => message.seq),
      ).toEqual(['1', '2', '3']);
    } finally {
      release();
    }
    await refetch;

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2', '3']);
  });

  it('keeps outgoing rows across a refetch and removes ones confirmed by history', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    addPendingChannelSend(CHANNEL, {
      clientMsgId: msg(2).clientMsgId,
      body: 'pending',
      createdAt: 1,
      status: 'pending',
    });
    addPendingChannelSend(CHANNEL, {
      clientMsgId: msg(3).clientMsgId,
      body: 'failed',
      createdAt: 2,
      status: 'pending',
    });
    failPendingChannelSend(CHANNEL, msg(3).clientMsgId, { retryable: true, reason: 'network' });

    // History already holds the pending send (its POST answer was lost); the failed one is not
    // there, so it must survive the refetch untouched.
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false }),
      ),
    );
    const probe = pendingSendsProbe();
    renderWithApi(createElement(MessagesProbe), { queryClient });

    await queryClient.refetchQueries({ queryKey: queryKey() });

    await waitFor(() => {
      expect(probe.result.current.map((row) => [row.clientMsgId, row.status])).toEqual([
        [msg(3).clientMsgId, 'failed'],
      ]);
    });
  });

  it('confirms an outgoing row from an older page without an unsent duplicate', async () => {
    const queryClient = createQueryClient({ retry: false });
    // The live page holds seq 51..100; the local send actually committed as seq 50 long ago and
    // only an older page can confirm it.
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        if (beforeSeq !== null) {
          return HttpResponse.json({ messages: [msg(50)], hasMore: false });
        }
        return HttpResponse.json({
          messages: Array.from({ length: CHANNEL_MESSAGES_LIMIT }, (_, index) => msg(51 + index)),
          hasMore: true,
        });
      }),
    );
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(50).clientMsgId,
        body: 'committed long ago',
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();
    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.hasNextPage).toBe(true);
    });

    const originalConfirm = composerDrafts.confirmPendingChannelSend;
    const confirm = vi
      .spyOn(composerDrafts, 'confirmPendingChannelSend')
      .mockImplementation((channelId, clientMsgId) => {
        const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
        expect(
          data?.pages
            .flatMap((page) => page.messages)
            .some((message) => message.clientMsgId === clientMsgId),
        ).toBe(true);
        originalConfirm(channelId, clientMsgId);
      });

    await act(async () => {
      await feed?.fetchNextPage();
    });

    await waitFor(() => {
      expect(probe.result.current).toHaveLength(0);
    });
    confirm.mockRestore();
  });

  it('confirms an own row from a newest refetch only after the canonical page is committed', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: 'pending',
        createdAt: 1,
        status: 'pending',
      });
    });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false }),
      ),
    );
    const probe = pendingSendsProbe();
    renderWithApi(createElement(MessagesProbe), { queryClient });

    const originalConfirm = composerDrafts.confirmPendingChannelSend;
    const confirm = vi
      .spyOn(composerDrafts, 'confirmPendingChannelSend')
      .mockImplementation((channelId, clientMsgId) => {
        const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
        expect(
          data?.pages[0]?.messages.some((message) => message.clientMsgId === clientMsgId),
        ).toBe(true);
        originalConfirm(channelId, clientMsgId);
      });

    await queryClient.refetchQueries({ queryKey: queryKey() });

    await waitFor(() => {
      expect(probe.result.current).toHaveLength(0);
    });
    confirm.mockRestore();
  });

  it('does not confirm an own pending row from a live event of another author with the same clientMsgId', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: 'pending',
        createdAt: 1,
        status: 'pending',
      });
    });
    const probe = pendingSendsProbe();
    renderWithApi(createElement(MessagesProbe), { queryClient });

    act(() => {
      applyMessageNewEvent(
        queryClient,
        CHANNEL,
        { message: msg(2, { authorId: OTHER_AUTHOR }) },
        AUTHOR,
      );
    });

    await waitFor(() => {
      const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
      expect(page?.messages).toHaveLength(2);
    });
    expect(probe.result.current).toHaveLength(1);
  });
});

describe('useSendMessage', () => {
  let send: ReturnType<typeof useSendMessage> | undefined;
  function SendProbe() {
    send = useSendMessage();
    return null;
  }
  function CombinedSendProbe() {
    send = useSendMessage();
    useChannelMessages(CHANNEL, AUTHOR);
    return null;
  }

  async function sendAnswered(answer: MessageResponse, cached: MessageResponse[]) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: cached, hasMore: false }));
    const reads = vi.fn(() => HttpResponse.json({ messages: cached, hasMore: false }));
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(answer, { status: 201 }),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, reads),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    await send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: answer.clientMsgId, body: answer.body },
    });
    return { queryClient, reads };
  }

  it('shows its own message at once without reading the page again', async () => {
    const { queryClient, reads } = await sendAnswered(msg(2), [msg(1)]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
    expect(reads).not.toHaveBeenCalled();
  });

  it('starts a catch-up when its own seq shows a message it never got', async () => {
    const { queryClient } = await sendAnswered(msg(3), [msg(1)]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '3']);
    expect(connectionMocks.syncWith).toHaveBeenCalledTimes(1);
  });

  it('creates an optimistic pending row before the POST resolves', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async () => {
        await held;
        return HttpResponse.json(msg(2), { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    try {
      const promise = send?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      });

      await waitFor(() => {
        expect(probe.result.current).toHaveLength(1);
        expect(probe.result.current[0]?.status).toBe('pending');
      });

      release();
      await promise;
      expect(probe.result.current).toHaveLength(0);
      const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
      expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    } finally {
      release();
    }
  });

  it('ends with one row when the POST answer arrives before the live event', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(msg(2), { status: 201 }),
      ),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    await send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
    });
    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) }, AUTHOR);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toHaveLength(2);
    expect(probe.result.current).toHaveLength(0);
  });

  it('ends with one row when the live event arrives before the POST answer', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    let release = () => {};
    let entered = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async () => {
        entered();
        await held;
        return HttpResponse.json(msg(2), { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    try {
      const promise = send?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      });

      await waitFor(() => {
        expect(probe.result.current[0]?.status).toBe('pending');
      });
      await enteredPromise;

      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) }, AUTHOR);
      await waitFor(() => {
        const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
        expect(page?.messages).toHaveLength(2);
        expect(probe.result.current).toHaveLength(0);
      });

      release();
      await promise;
      const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
      expect(page?.messages).toHaveLength(2);
      expect(probe.result.current).toHaveLength(0);
    } finally {
      release();
    }
  });

  it('keeps a late 5xx from turning a confirmed row back to failed', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async () => {
        await held;
        return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    try {
      const promise = send?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      });
      await waitFor(() => {
        expect(probe.result.current).toHaveLength(1);
      });
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2) }, AUTHOR);
      release();
      await promise?.catch(() => undefined);

      const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
      expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
      expect(probe.result.current).toHaveLength(0);
    } finally {
      release();
    }
  });

  it('turns a network failure into a failed row with the same key on retry', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const keys: string[] = [];
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, async ({ request }) => {
        const body = (await request.json()) as { clientMsgId: string };
        keys.push(body.clientMsgId);
        if (keys.length === 1) return HttpResponse.error();
        return HttpResponse.json({ ...msg(2), clientMsgId: body.clientMsgId }, { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    const clientMsgId = msg(2).clientMsgId;
    await send
      ?.mutateAsync({ channelId: CHANNEL, data: { clientMsgId, body: 'hello' } })
      .catch(() => undefined);
    await waitFor(() => {
      expect(probe.result.current[0]?.status).toBe('failed');
    });

    await send?.mutateAsync({ channelId: CHANNEL, data: { clientMsgId, body: 'hello' } });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(probe.result.current).toHaveLength(0);
  });

  it('turns a 4xx into a final failed row without retrying automatically', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const posts = vi.fn(() =>
      HttpResponse.json(
        { statusCode: 403, code: 'message.send_forbidden', message: 'Forbidden' },
        { status: 403 },
      ),
    );
    server.use(http.post(`*/api/channels/${CHANNEL}/messages`, posts));
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    await send
      ?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      })
      .catch(() => undefined);

    expect(posts).toHaveBeenCalledTimes(1);
    expect(probe.result.current).toHaveLength(1);
    const failed = probe.result.current[0];
    expect(failed?.status).toBe('failed');
    expect(failed?.status === 'failed' && failed.failure.retryable).toBe(false);
    expect(failed?.status === 'failed' && failed.failure.code).toBe('message.send_forbidden');
  });

  it('confirms a send whose answer was lost when the newest page already has it', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    // The server stored the message, but the connection dropped before its 201 arrived.
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () => HttpResponse.error()),
      http.get(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false }),
      ),
    );
    vi.mocked(useAuthMe).mockImplementation(
      () => ({ data: { id: AUTHOR } }) as unknown as ReturnType<typeof useAuthMe>,
    );
    try {
      renderWithApi(createElement(SendProbe), { queryClient });
      const probe = pendingSendsProbe();

      const answer = await send?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      });

      expect(answer?.id).toBe(msg(2).id);
      await waitFor(() => {
        expect(probe.result.current).toHaveLength(0);
      });
      const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
      expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    } finally {
      vi.mocked(useAuthMe).mockImplementation(
        () => ({ data: undefined }) as unknown as ReturnType<typeof useAuthMe>,
      );
    }
  });

  it('does not take a stored message for this send while the current user is unknown', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const reads = vi.fn(() => HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false }));
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () => HttpResponse.error()),
      http.get(`*/api/channels/${CHANNEL}/messages`, reads),
    );
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    await send
      ?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
      })
      .catch(() => undefined);

    // Without a known author a key match proves nothing: the row stays failed with Retry.
    await waitFor(() => {
      expect(probe.result.current[0]?.status).toBe('failed');
    });
    expect(reads).not.toHaveBeenCalled();
  });

  it('marks a lost answer failed with an unknown outcome when the newest page lacks it', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    // Another author's message under the same key does not count as this send.
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () => HttpResponse.error()),
      http.get(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json({
          messages: [msg(1), msg(2, { authorId: OTHER_AUTHOR })],
          hasMore: false,
        }),
      ),
    );
    vi.mocked(useAuthMe).mockImplementation(
      () => ({ data: { id: AUTHOR } }) as unknown as ReturnType<typeof useAuthMe>,
    );
    try {
      renderWithApi(createElement(SendProbe), { queryClient });
      const probe = pendingSendsProbe();

      await send
        ?.mutateAsync({
          channelId: CHANNEL,
          data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
        })
        .catch(() => undefined);

      await waitFor(() => {
        expect(probe.result.current[0]?.status).toBe('failed');
      });
      const failed = probe.result.current[0];
      expect(failed?.status === 'failed' && failed.failure).toEqual({
        retryable: true,
        reason: 'network',
        outcomeUnknown: true,
      });
    } finally {
      vi.mocked(useAuthMe).mockImplementation(
        () => ({ data: undefined }) as unknown as ReturnType<typeof useAuthMe>,
      );
    }
  });

  it('waits the full send timeout, then checks the newest page before failing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const reads = vi.fn(() => HttpResponse.json({ messages: [msg(1)], hasMore: false }));
    server.use(http.get(`*/api/channels/${CHANNEL}/messages`, reads));
    let signal: AbortSignal | undefined;
    vi.mocked(messagesCreate).mockImplementationOnce((_channelId, _body, options) => {
      signal = (options as { signal?: AbortSignal } | undefined)?.signal;
      // A slow network: the answer never comes.
      return new Promise<never>(() => undefined);
    });
    vi.mocked(useAuthMe).mockImplementation(
      () => ({ data: { id: AUTHOR } }) as unknown as ReturnType<typeof useAuthMe>,
    );
    try {
      renderWithApi(createElement(SendProbe), { queryClient });
      const probe = pendingSendsProbe();

      const promise = send
        ?.mutateAsync({
          channelId: CHANNEL,
          data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
        })
        .catch(() => undefined);

      // Five seconds is no longer a failure: a slow network or a token refresh may take longer.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(probe.result.current[0]?.status).toBe('pending');
      expect(signal?.aborted).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 5_000);
      });
      await waitFor(() => {
        expect(probe.result.current[0]?.status).toBe('failed');
      });
      expect(signal?.aborted).toBe(true);
      expect(reads).toHaveBeenCalledTimes(1);
      const failed = probe.result.current[0];
      expect(failed?.status === 'failed' && failed.failure.reason).toBe('timeout');
      expect(failed?.status === 'failed' && failed.failure.outcomeUnknown).toBe(true);
      await promise;
    } finally {
      vi.useRealTimers();
      vi.mocked(useAuthMe).mockImplementation(
        () => ({ data: undefined }) as unknown as ReturnType<typeof useAuthMe>,
      );
    }
  });

  it('fails fast instead of pausing when the browser reports offline', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const post = vi.fn(() => HttpResponse.json(msg(2), { status: 201 }));
    server.use(http.post(`*/api/channels/${CHANNEL}/messages`, post));
    renderWithApi(createElement(SendProbe), { queryClient });
    const probe = pendingSendsProbe();

    // A real browser fires the `offline` event (e.g. on DevTools offline), so React Query's
    // onlineManager goes offline and would pause a default mutation before its mutationFn —
    // and its offline check, timeout and abort handle — ever ran (UL-193).
    onlineManager.setOnline(false);
    Object.defineProperty(window.navigator, 'onLine', {
      value: false,
      configurable: true,
      writable: true,
    });

    let promise: Promise<unknown> | undefined;
    try {
      promise = send
        ?.mutateAsync({
          channelId: CHANNEL,
          data: { clientMsgId: msg(2).clientMsgId, body: msg(2).body },
        })
        .catch(() => undefined);

      await waitFor(() => {
        expect(probe.result.current).toHaveLength(1);
        expect(probe.result.current[0]?.status).toBe('failed');
      });
      expect(post).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
      Object.defineProperty(window.navigator, 'onLine', {
        value: true,
        configurable: true,
        writable: true,
      });
    }
    await promise;
  });

  it('keeps the outgoing row when an own POST falls below the boundary and the reset fails', async () => {
    const queryClient = createQueryClient({ retry: false });
    // The newest page starts at seq 51; the pending send committed as seq 25, below the window.
    queryClient.setQueryData(queryKey(), {
      pages: [
        { messages: [msg(51), msg(52)], hasMore: true },
        { messages: [msg(1)], hasMore: true, offset: -50 },
      ],
      pageParams: [null, { beforeSeq: '51', endOffset: 0 }],
    });
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(25).clientMsgId,
        body: 'below',
        createdAt: 1,
        status: 'pending',
      });
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(msg(25), { status: 201 }),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, () => HttpResponse.error()),
    );
    const probe = pendingSendsProbe();
    renderWithApi(createElement(SendProbe), { queryClient });

    await send
      ?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(25).clientMsgId, body: 'below' },
      })
      .catch(() => undefined);

    await waitFor(() => {
      expect(queryClient.getQueryData(queryKey())).toBeUndefined();
    });
    expect(probe.result.current).toHaveLength(1);
  });

  it('confirms an own POST below the boundary after the reset loads the canonical message', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), {
      pages: [
        { messages: [msg(51), msg(52)], hasMore: true },
        { messages: [msg(1)], hasMore: true, offset: -50 },
      ],
      pageParams: [null, { beforeSeq: '51', endOffset: 0 }],
    });
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(25).clientMsgId,
        body: 'below',
        createdAt: 1,
        status: 'pending',
      });
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(msg(25), { status: 201 }),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json({ messages: [msg(25), msg(51), msg(52)], hasMore: false }),
      ),
    );
    const probe = pendingSendsProbe();
    renderWithApi(createElement(CombinedSendProbe), { queryClient });

    await send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: msg(25).clientMsgId, body: 'below' },
    });

    await waitFor(() => {
      expect(probe.result.current).toHaveLength(0);
    });
    const data = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
    expect(data?.pages[0]?.messages.map((message) => message.seq)).toContain('25');
  });

  it('keeps the outgoing row when a POST answer arrives in history view and the reset fails', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), {
      pages: [{ messages: [msg(1)], hasMore: true, offset: -100 }],
      pageParams: [{ beforeSeq: '51', endOffset: -100 }],
    });
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: 'history',
        createdAt: 1,
        status: 'pending',
      });
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(msg(2), { status: 201 }),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, () => HttpResponse.error()),
    );
    const probe = pendingSendsProbe();
    renderWithApi(createElement(CombinedSendProbe), { queryClient });

    await send
      ?.mutateAsync({
        channelId: CHANNEL,
        data: { clientMsgId: msg(2).clientMsgId, body: 'history' },
      })
      .catch(() => undefined);

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.status).toBe('error');
    });
    expect(probe.result.current).toHaveLength(1);
  });

  it('does not take a page of history from under the hand of a reader who sends (UL-852)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const history = {
      pages: [{ messages: [msg(1)], hasMore: false, offset: -100 }],
      pageParams: [{ beforeSeq: '2', endOffset: -99 }],
    };
    queryClient.setQueryData(queryKey(), history);
    const store = getNewMessagesStore(queryClient, CHANNEL);
    store.setState({ isHeld: true });
    let afterMutate: unknown;
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () => {
        afterMutate = queryClient.getQueryData(queryKey());
        store.setState({ returnsOnceFree: false });
        return HttpResponse.json(msg(2), { status: 201 });
      }),
    );
    renderWithApi(createElement(SendProbe), { queryClient });

    const data = { clientMsgId: msg(2).clientMsgId, body: 'own' };
    await send?.mutateAsync({ channelId: CHANNEL, data });

    expect(afterMutate).toEqual(history);
    expect(queryClient.getQueryData(queryKey())).toEqual(history);
    expect(store.getState().returnsOnceFree).toBe(true);
  });

  it('confirms from the exact own copy, not a foreign cached message with the same clientMsgId', async () => {
    const queryClient = createQueryClient({ retry: false });
    // A full newest page where someone else's message at the edge reused our pending key.
    const reusedKey = msg(1).clientMsgId;
    const foreignAtEdge = msg(CHANNEL_MESSAGES_LIMIT + 2, {
      authorId: OTHER_AUTHOR,
      clientMsgId: reusedKey,
    });
    queryClient.setQueryData(
      queryKey(),
      feedData({
        messages: [
          ...Array.from({ length: CHANNEL_MESSAGES_LIMIT }, (_, index) => msg(index + 2)),
          foreignAtEdge,
        ],
        hasMore: false,
      }),
    );
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: reusedKey,
        body: 'own',
        createdAt: 1,
        status: 'pending',
      });
    });
    server.use(
      http.post(`*/api/channels/${CHANNEL}/messages`, () =>
        HttpResponse.json(msg(1, { clientMsgId: reusedKey }), { status: 201 }),
      ),
    );
    const probe = pendingSendsProbe();
    renderWithApi(createElement(SendProbe), { queryClient });

    await send?.mutateAsync({
      channelId: CHANNEL,
      data: { clientMsgId: reusedKey, body: 'own' },
    });

    // The own canonical is kept on the full page (not trimmed), so the row confirms from the
    // exact own copy, never from the foreign message under the same key (UL-193).
    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(
      page?.messages.some((message) => message.id === msg(1).id && message.authorId === AUTHOR),
    ).toBe(true);
    expect(probe.result.current).toHaveLength(0);
  });
});

describe('removeOutgoingMessage', () => {
  function failedRow(failure: Parameters<typeof failPendingChannelSend>[2]) {
    act(() => {
      addPendingChannelSend(CHANNEL, {
        clientMsgId: msg(2).clientMsgId,
        body: 'hello',
        createdAt: 1,
        status: 'pending',
      });
      failPendingChannelSend(CHANNEL, msg(2).clientMsgId, failure);
    });
  }

  it('deletes a send that certainly did not go through without reading the feed again', () => {
    const queryClient = createQueryClient({ retry: false });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    failedRow({ retryable: true, reason: 'offline' });
    const probe = pendingSendsProbe();
    expect(probe.result.current[0]?.status).toBe('failed');

    act(() => {
      removeOutgoingMessage(queryClient, CHANNEL, msg(2).clientMsgId);
    });

    expect(probe.result.current).toHaveLength(0);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('hides a send with an unknown outcome and reads the newest page again', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    failedRow({ retryable: true, reason: 'timeout', outcomeUnknown: true });
    const probe = pendingSendsProbe();

    act(() => {
      removeOutgoingMessage(queryClient, CHANNEL, msg(2).clientMsgId);
    });

    expect(probe.result.current).toHaveLength(0);
    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKey() });
    });
  });
});

describe('useEditMessage', () => {
  let edit: ReturnType<typeof useEditMessage> | undefined;
  function EditProbe() {
    edit = useEditMessage();
    return null;
  }

  async function editAnswered(answer: MessageResponse, cached: MessageResponse[]) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: cached, hasMore: true }));
    const reads = vi.fn(() => HttpResponse.json({ messages: cached, hasMore: true }));
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${answer.id}`, () =>
        HttpResponse.json(answer),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, reads),
    );
    renderWithApi(createElement(EditProbe), { queryClient });
    await edit?.mutateAsync({
      channelId: CHANNEL,
      messageId: answer.id,
      data: { body: answer.body, version: answer.version - 1 },
    });
    return { queryClient, reads };
  }

  it('replaces only the edited message in the cached page without an extra GET', async () => {
    const [a, b] = [msg(1), msg(2)];
    const answer = { ...a, body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z' };
    const { queryClient, reads } = await editAnswered(answer, [a, b]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([answer, b]);
    expect(page?.hasMore).toBe(true);
    expect(reads).not.toHaveBeenCalled();
  });

  it('leaves the page unchanged when the edited message is not in the cache', async () => {
    const answer = { ...msg(99), body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z' };
    const { queryClient } = await editAnswered(answer, [msg(1), msg(2)]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((m) => m.seq)).toEqual(['1', '2']);
  });

  it('keeps a live message that arrived while a cancelled read was in flight', async () => {
    const [a, b] = [msg(1), msg(2)];
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: false }));
    let releaseRead: () => void = () => undefined;
    const readStarted = new Promise<void>((started) => {
      server.use(
        http.get(`*/api/channels/${CHANNEL}/messages`, async () => {
          started();
          await new Promise<void>((release) => {
            releaseRead = release;
          });
          return HttpResponse.json({ messages: [a, b], hasMore: false });
        }),
      );
    });
    const answer = { ...a, body: 'edited', version: 2, editedAt: '2026-11-18T12:00:00.000Z' };
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${a.id}`, () => HttpResponse.json(answer)),
    );
    renderWithApi(createElement(EditProbe), { queryClient });

    // A background read starts, then seq 3 arrives live while it is still in flight.
    queryClient
      .infiniteQuery({
        queryKey: queryKey(),
        initialPageParam: null,
        staleTime: 0,
        queryFn: async ({ signal }) =>
          (
            await fetch(`http://api.example.invalid/api/channels/${CHANNEL}/messages`, { signal })
          ).json() as Promise<MessagesList200>,
      })
      // The edit cancels this read.
      .catch(() => undefined);
    await readStarted;
    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) }, AUTHOR);

    await act(async () => {
      await edit?.mutateAsync({
        channelId: CHANNEL,
        messageId: a.id,
        data: { body: 'edited', version: 1 },
      });
    });
    releaseRead();

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((m) => [m.seq, m.body])).toEqual([
      ['1', 'edited'],
      ['2', 'message 2'],
      ['3', 'message 3'],
    ]);
  });

  it('keeps the tombstone when an edit answer arrives after the delete was applied', async () => {
    const deleted = msg(1, { body: '', version: 2, deletedAt: '2026-11-18T12:00:00.000Z' });
    const answer = { ...msg(1), body: 'edited', version: 2, editedAt: '2026-11-18T11:00:00.000Z' };
    const { queryClient } = await editAnswered(answer, [deleted, msg(2)]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([deleted, msg(2)]);
  });

  it('invalidates the page on a 404 so a message deleted elsewhere shows its tombstone', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${msg(1).id}`, () =>
        HttpResponse.json(
          { statusCode: 404, code: 'message.not_found', message: 'Not found', error: 'Not Found' },
          { status: 404 },
        ),
      ),
    );
    renderWithApi(createElement(EditProbe), { queryClient });
    await expect(
      edit?.mutateAsync({
        channelId: CHANNEL,
        messageId: msg(1).id,
        data: { body: 'edited', version: 1 },
      }),
    ).rejects.toBeDefined();

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });

  it('invalidates the page on a 409 conflict so the feed can refresh in the background', async () => {
    const [a, b] = [msg(1), msg(2)];
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: false }));
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${a.id}`, () =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'message.version_conflict',
            message: 'Conflict',
            error: 'Conflict',
          },
          { status: 409 },
        ),
      ),
    );
    renderWithApi(createElement(EditProbe), { queryClient });
    await expect(
      edit?.mutateAsync({
        channelId: CHANNEL,
        messageId: a.id,
        data: { body: 'edited', version: 1 },
      }),
    ).rejects.toBeDefined();

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });

  it('applies the socket event after the mutation response', async () => {
    const [a, b] = [msg(1), msg(2)];
    const answer = updated();
    const { queryClient } = await editAnswered(answer, [a, b]);

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: answer });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([answer, b]);
  });

  it('keeps a later socket edit when a stale mutation response arrives later', async () => {
    const [a, b] = [msg(1), msg(2)];
    const staleAnswer = updated();
    const liveEvent = updated({
      body: 'live edit',
      version: 3,
      editedAt: '2026-11-18T13:00:00.000Z',
    });

    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [a, b], hasMore: true }));

    let releasePatch: () => void = () => undefined;
    let patchHandlerCalled = false;
    server.use(
      http.patch(`*/api/channels/${CHANNEL}/messages/${a.id}`, async () => {
        patchHandlerCalled = true;
        await new Promise<void>((resolve) => {
          releasePatch = resolve;
        });
        return HttpResponse.json(staleAnswer);
      }),
    );
    renderWithApi(createElement(EditProbe), { queryClient });

    const mutationPromise = edit?.mutateAsync({
      channelId: CHANNEL,
      messageId: a.id,
      data: { body: staleAnswer.body, version: a.version },
    });

    await waitFor(() => {
      expect(patchHandlerCalled).toBe(true);
    });
    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: liveEvent });
    releasePatch();

    await mutationPromise;

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([liveEvent, b]);
  });
});

describe('catchUpChannelMessages', () => {
  it('loads messages after the synced seq and merges them once in order', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [msg(1), msg(2), msg(4)], hasMore: false }),
    );
    const requested: string[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const url = new URL(request.url);
        requested.push(url.search);
        if (url.searchParams.get('afterSeq') === '2') {
          return HttpResponse.json({ messages: [msg(3), msg(4)], hasMore: false });
        }
        return HttpResponse.json({
          messages: [msg(1), msg(2), msg(3), msg(4)],
          hasMore: false,
        });
      }),
    );

    await catchUpChannelMessages(queryClient, CHANNEL);

    expect(
      requested.some((query) => {
        const params = new URLSearchParams(query);
        return params.get('afterSeq') === '2' && params.get('limit') === '100';
      }),
    ).toBe(true);
    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2', '3', '4']);
  });

  it('resets to the newest page when the catch-up page has more', async () => {
    const queryClient = createQueryClient({ retry: false });
    let stored = [msg(1), msg(2)];
    const requested: string[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const url = new URL(request.url);
        requested.push(url.search);
        const limit = Number(url.searchParams.get('limit') ?? '100');
        const afterSeq = url.searchParams.get('afterSeq');
        const rows =
          afterSeq === null
            ? stored
            : stored.filter((message) => BigInt(message.seq) > BigInt(afterSeq));
        const page = afterSeq === null ? rows.slice(-limit) : rows.slice(0, limit);
        return HttpResponse.json({ messages: page, hasMore: rows.length > limit });
      }),
    );

    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(feed?.data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    });

    stored = [...stored, ...Array.from({ length: 248 }, (_, index) => msg(index + 3))];

    await catchUpChannelMessages(queryClient, CHANNEL);

    await waitFor(() => {
      expect(feed?.data?.messages.at(-1)?.seq).toBe('250');
    });
    const seqs = feed?.data?.messages.map((message) => message.seq) ?? [];
    expect(Number(seqs[0])).toBeGreaterThanOrEqual(151);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(
      requested.some((query) => {
        const params = new URLSearchParams(query);
        return params.get('afterSeq') === '2' && params.get('limit') === '100';
      }),
    ).toBe(true);
    expect(
      requested.some((query) => {
        const params = new URLSearchParams(query);
        return params.get('afterSeq') === null;
      }),
    ).toBe(true);
  });
});

describe('catchUpChannelMessages: first load, history mode, pages (UL-186 review)', () => {
  type Feed = InfiniteData<
    MessagesList200 & { offset?: number },
    { beforeSeq: string; endOffset: number } | null
  >;

  /** A first load whose first answer is held (and stale), every later one answered at once. */
  function heldFirstLoad() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, async () => {
        reads += 1;
        if (reads === 1) {
          await gate;
          return HttpResponse.json({ messages: [msg(1)], hasMore: false });
        }
        return HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false });
      }),
    );
    return { release, reads: () => reads };
  }

  it('a reconnect cancels a first load in flight and reads again', async () => {
    const queryClient = createQueryClient({ retry: false });
    const first = heldFirstLoad();
    let feed: ReturnType<typeof useChannelMessages> | undefined;
    renderWithApi(
      createElement(MessagesProbe, {
        observe: (result: ReturnType<typeof useChannelMessages>) => {
          feed = { ...result };
        },
      }),
      { queryClient },
    );
    await waitFor(() => {
      expect(first.reads()).toBe(1);
    });

    const done = catchUpChannelMessages(queryClient, CHANNEL);
    first.release();
    await done;

    await waitFor(() => {
      expect(feed?.data?.messages.map((message) => message.seq)).toEqual(['1', '2']);
    });
    expect(first.reads()).toBe(2);
  });

  it('opening a channel on a live connection joins a first load in flight', async () => {
    const queryClient = createQueryClient({ retry: false });
    const first = heldFirstLoad();
    renderWithApi(createElement(MessagesProbe), { queryClient });
    await waitFor(() => {
      expect(first.reads()).toBe(1);
    });

    const done = catchUpChannelMessages(queryClient, CHANNEL, 'join');
    first.release();
    await done;

    expect(first.reads()).toBe(1);
    expect(
      queryClient.getQueryData<Feed>(queryKey())?.pages[0]?.messages.map((message) => message.seq),
    ).toEqual(['1']);
  });

  it('leaves a reader in history mode alone', async () => {
    const queryClient = createQueryClient({ retry: false });
    const history: Feed = {
      pages: [{ messages: [msg(1), msg(2)], hasMore: true }],
      pageParams: [{ beforeSeq: '3', endOffset: 0 }],
    };
    queryClient.setQueryData(queryKey(), history);
    const reads = vi.fn(() => HttpResponse.json({ messages: [msg(3)], hasMore: false }));
    server.use(http.get(`*/api/channels/${CHANNEL}/messages`, reads));

    await catchUpChannelMessages(queryClient, CHANNEL);

    expect(reads).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(queryKey())).toEqual(history);
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
  });

  it.each([
    ['an append', false],
    ['a reset', true],
  ])('does not touch the window when history mode starts during %s', async (_kind, behind) => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1), msg(2)], hasMore: false }));
    const history: Feed = {
      pages: [{ messages: [msg(1)], hasMore: true }],
      pageParams: [{ beforeSeq: '2', endOffset: 0 }],
    };
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const afterSeq = new URL(request.url).searchParams.get('afterSeq');
        if (afterSeq !== null) {
          // The reader scrolls into history while the request runs.
          queryClient.setQueryData(queryKey(), history);
        }
        return HttpResponse.json({ messages: [msg(3), msg(4)], hasMore: behind });
      }),
    );

    await catchUpChannelMessages(queryClient, CHANNEL);

    expect(queryClient.getQueryData(queryKey())).toEqual(history);
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
  });

  it('drops a late answer that live events pushed below the whole window', async () => {
    const queryClient = createQueryClient({ retry: false });
    const seqRange = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => msg(from + index));
    queryClient.setQueryData<Feed>(queryKey(), {
      pages: [
        { messages: seqRange(3, 52), hasMore: true, offset: 2 },
        { messages: seqRange(1, 2), hasMore: false, offset: 0 },
      ],
      pageParams: [null, { beforeSeq: '3', endOffset: 2 }],
    });
    // Events 55-654 arrived while the request ran: the window is now 155-654.
    const pages = Array.from({ length: 10 }, (_, index) => {
      const to = 654 - index * 50;
      return { messages: seqRange(to - 49, to), hasMore: true, offset: to - 49 };
    });
    const moved: Feed = {
      pages,
      pageParams: [
        null,
        ...pages.slice(0, -1).map((page) => ({
          beforeSeq: page.messages[0]!.seq,
          endOffset: page.offset,
        })),
      ],
    };
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        if (new URL(request.url).searchParams.get('afterSeq') === '52') {
          queryClient.setQueryData(queryKey(), moved);
          return HttpResponse.json({ messages: [msg(53), msg(54)], hasMore: false });
        }
        return new Promise<never>(() => undefined);
      }),
    );

    await catchUpChannelMessages(queryClient, CHANNEL);

    const data = queryClient.getQueryData<Feed>(queryKey());
    const seqs = data?.pages
      .toReversed()
      .flatMap((page) => page.messages)
      .map((message) => Number(message.seq));
    expect(seqs).toEqual(Array.from({ length: 500 }, (_, index) => 155 + index));
    expect(data).toEqual(moved);
  });

  it('dedups against every page after live events split the live page meanwhile', async () => {
    const queryClient = createQueryClient({ retry: false });
    const before: Feed = {
      pages: [
        { messages: [msg(4), msg(5, { version: 3, body: 'edited' })], hasMore: true, offset: 2 },
        { messages: [msg(1), msg(2)], hasMore: false, offset: 0 },
      ],
      pageParams: [null, { beforeSeq: '4', endOffset: 2 }],
    };
    queryClient.setQueryData(queryKey(), before);
    const split: Feed = {
      pages: [
        { messages: [msg(6)], hasMore: true, offset: 4 },
        { messages: [msg(4), msg(5, { version: 3, body: 'edited' })], hasMore: true, offset: 2 },
        { messages: [msg(1), msg(2)], hasMore: false, offset: 0 },
      ],
      pageParams: [null, { beforeSeq: '6', endOffset: 4 }, { beforeSeq: '4', endOffset: 2 }],
    };
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const afterSeq = new URL(request.url).searchParams.get('afterSeq');
        if (afterSeq === '2') {
          queryClient.setQueryData(queryKey(), split);
          return HttpResponse.json({
            messages: [msg(3), msg(4, { version: 2, body: 'v2' }), msg(5), msg(6)],
            hasMore: false,
          });
        }
        // The refetch after the merge: keep the server out of the picture.
        return new Promise<never>(() => undefined);
      }),
    );

    await catchUpChannelMessages(queryClient, CHANNEL);

    const data = queryClient.getQueryData<Feed>(queryKey());
    const pageSeqs = data?.pages.map((page) => page.messages.map((message) => message.seq));
    expect(pageSeqs).toEqual([['6'], ['4', '5'], ['1', '2', '3']]);
    expect(data?.pageParams).toEqual(split.pageParams);
    const all = data?.pages.flatMap((page) => page.messages) ?? [];
    expect(all.find((message) => message.seq === '4')?.version).toBe(2);
    // The cached copy of 5 is newer than the one the catch-up read.
    expect(all.find((message) => message.seq === '5')?.body).toBe('edited');
  });
});

describe('subscribeToChannelMessages', () => {
  it('subscribes once, handles the event, and removes only its own listeners', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [], hasMore: false }));
    const { socket, fire, listenerCount } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
    fire({ message: msg(1) });
    unsubscribe();
    fire({ message: msg(2) });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1']);
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_NEW_EVENT, expect.any(Function));
    expect(listenerCount()).toBe(0);
  });

  it('registers all three message listeners and removes them on unsubscribe', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1), msg(2)], hasMore: false }));
    const { socket, fireUpdated, fireDeleted, listenerCount } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_NEW_EVENT, expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_UPDATED_EVENT, expect.any(Function));
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_DELETED_EVENT, expect.any(Function));

    fireUpdated({ message: updated() });
    fireDeleted({ message: deleted() });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([deleted(), msg(2)]);

    unsubscribe();
    fireUpdated({ message: updated() });
    fireDeleted({ message: deleted({ id: msg(2).id }) });

    expect(listenerCount()).toBe(0);
    expect(queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0]).toEqual(
      page,
    );
  });

  it('refetches a cached page when the subscription starts, even a fresh one', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
    const { socket } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('the registered catch-up fills missed messages after a reconnect', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [msg(1), msg(2), msg(4)], hasMore: false }),
    );
    const requested: string[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const url = new URL(request.url);
        requested.push(url.search);
        if (url.searchParams.get('afterSeq') === '2') {
          return HttpResponse.json({ messages: [msg(3), msg(4)], hasMore: false });
        }
        return HttpResponse.json({
          messages: [msg(1), msg(2), msg(3), msg(4)],
          hasMore: false,
        });
      }),
    );
    const { socket } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);
    const task = [...connectionMocks.tasks][0];

    expect(task).toBeDefined();
    await task?.();

    expect(
      requested.some((query) => {
        const params = new URLSearchParams(query);
        return params.get('afterSeq') === '2' && params.get('limit') === '100';
      }),
    ).toBe(true);
    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '2', '3', '4']);
    unsubscribe();
  });

  it('reads the newest page at once when the catch-up of the opening fails (UL-808)', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const requested: string[] = [];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const after = new URL(request.url).searchParams.get('afterSeq');
        requested.push(after === null ? 'newest' : 'catch-up');
        return after === null
          ? HttpResponse.json({ messages: [msg(1), msg(2)], hasMore: false })
          : HttpResponse.json({ statusCode: 429, message: 'slow down' }, { status: 429 });
      }),
    );
    connectionMocks.runCatchUp.mockImplementationOnce((task) => task().catch(() => undefined));
    // A fresh cache: the mounted feed itself asks for nothing.
    const { result } = renderHook(() => useChannelMessages(CHANNEL, AUTHOR), {
      wrapper: ({ children }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    const unsubscribe = subscribeToChannelMessages(
      CHANNEL,
      queryClient,
      fakeSocket(true).socket,
      AUTHOR,
    );
    await waitFor(() => {
      expect(result.current.data?.messages.map(({ seq }) => seq)).toEqual(['1', '2']);
    });
    expect(requested).toEqual(['catch-up', 'newest']);
    unsubscribe();
  });

  it('registers one catch-up while subscribed and starts it quietly on a connected socket', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const { socket } = fakeSocket(true);

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket, AUTHOR);

    expect(connectionMocks.registerCatchUp).toHaveBeenCalledTimes(1);
    expect(connectionMocks.tasks.size).toBe(1);
    // Opening a channel is not a reconnect: no `syncWith`, so no syncing banner.
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);
    expect(connectionMocks.syncWith).not.toHaveBeenCalled();
    expect(socket.on).not.toHaveBeenCalledWith('connect', expect.any(Function));

    unsubscribe();

    expect(connectionMocks.tasks.size).toBe(0);
  });
});

describe('useDeleteMessage', () => {
  let remove: ReturnType<typeof useDeleteMessage> | undefined;
  function DeleteProbe() {
    remove = useDeleteMessage();
    return null;
  }

  async function deleteAnswered(answer: MessageResponse, cached: MessageResponse[]) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: cached, hasMore: true }));
    const reads = vi.fn(() => HttpResponse.json({ messages: cached, hasMore: true }));
    server.use(
      http.delete(`*/api/channels/${CHANNEL}/messages/${answer.id}`, () =>
        HttpResponse.json(answer),
      ),
      http.get(`*/api/channels/${CHANNEL}/messages`, reads),
    );
    renderWithApi(createElement(DeleteProbe), { queryClient });
    await remove?.mutateAsync({
      channelId: CHANNEL,
      messageId: answer.id,
    });
    return { queryClient, reads };
  }

  it('replaces only the deleted message with its tombstone in the cached page without an extra GET', async () => {
    const [a, b] = [msg(1), msg(2)];
    const answer = { ...a, body: '', deletedAt: '2026-11-18T12:00:00.000Z' };
    const { queryClient, reads } = await deleteAnswered(answer, [a, b]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toEqual([answer, b]);
    expect(page?.hasMore).toBe(true);
    expect(reads).not.toHaveBeenCalled();
  });

  it('leaves the page unchanged when the deleted message is not in the cache', async () => {
    const answer = { ...msg(99), body: '', deletedAt: '2026-11-18T12:00:00.000Z' };
    const { queryClient } = await deleteAnswered(answer, [msg(1), msg(2)]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((m) => m.seq)).toEqual(['1', '2']);
  });

  it('invalidates the page on a 404 so the feed shows what the server has', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    server.use(
      http.delete(`*/api/channels/${CHANNEL}/messages/${msg(1).id}`, () =>
        HttpResponse.json(
          { statusCode: 404, code: 'message.not_found', message: 'Not found', error: 'Not Found' },
          { status: 404 },
        ),
      ),
    );
    renderWithApi(createElement(DeleteProbe), { queryClient });
    await expect(
      remove?.mutateAsync({ channelId: CHANNEL, messageId: msg(1).id }),
    ).rejects.toBeDefined();

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });
});

describe('applyMessageChanges and reaction chips (UL-246)', () => {
  const chips = [{ emoji: '👍', count: 1, mine: false }];

  it('keeps the cached chips over a mutation answer, which never carries them', () => {
    const data = feedData({ messages: [msg(1, { reactions: chips })], hasMore: false });

    const next = applyMessageChanges(data, [updated()]);

    expect(next.pages[0]?.messages[0]).toEqual({ ...updated(), reactions: chips });
  });

  it('drops the cached chips when a history read has none: the last reaction was taken back', () => {
    const data = feedData({ messages: [msg(1, { reactions: chips })], hasMore: false });

    const next = applyMessageChanges(data, [msg(1, { version: 2 })], true);

    expect(next.pages[0]?.messages[0]?.reactions).toBeUndefined();
  });

  it('carries no chips onto a tombstone', () => {
    const data = feedData({ messages: [msg(1, { reactions: chips })], hasMore: false });

    const next = applyMessageChanges(data, [deleted()]);

    expect(next.pages[0]?.messages[0]?.reactions).toBeUndefined();
  });
});

describe('appendTaskToMessage (UL-284)', () => {
  const plaque = {
    key: 'WEB-7',
    projectKey: 'WEB',
    title: 'Fix the login page',
    status: 'TODO' as const,
  };

  it('attaches the plaque to the cached row wherever in the pages it sits', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), {
      pages: [
        { messages: [msg(3)], hasMore: true },
        { messages: [msg(1), msg(2)], hasMore: true, offset: -2 },
      ],
      pageParams: [null, { beforeSeq: '3', endOffset: -2 }],
    });

    await appendTaskToMessage(queryClient, CHANNEL, msg(1).id, plaque);

    const data =
      queryClient.getQueryData<InfiniteData<MessagesList200 & { offset?: number }>>(queryKey());
    expect(data?.pages[0]?.messages).toEqual([msg(3)]);
    expect(data?.pages[1]?.messages[0]?.tasks).toEqual([plaque]);
    expect(data?.pages[1]?.messages[1]?.tasks).toBeUndefined();
  });

  it('adds a second task to a row that already carries one', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [{ ...msg(1), tasks: [plaque] }], hasMore: false }),
    );

    await appendTaskToMessage(queryClient, CHANNEL, msg(1).id, { ...plaque, key: 'WEB-8' });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages[0]?.tasks?.map((task) => task.key)).toEqual(['WEB-7', 'WEB-8']);
  });

  it('does not duplicate a plaque, change the data identity for an unknown id or touch an empty cache', async () => {
    const queryClient = createQueryClient({ retry: false });
    const withPlaque = feedData({ messages: [{ ...msg(1), tasks: [plaque] }], hasMore: false });
    queryClient.setQueryData(queryKey(), withPlaque);

    await appendTaskToMessage(queryClient, CHANNEL, msg(1).id, plaque);
    expect(queryClient.getQueryData(queryKey())).toBe(withPlaque);

    await appendTaskToMessage(queryClient, CHANNEL, msg(99).id, { ...plaque, key: 'WEB-9' });
    expect(queryClient.getQueryData(queryKey())).toBe(withPlaque);

    await appendTaskToMessage(queryClient, OTHER_CHANNEL, msg(1).id, { ...plaque, key: 'WEB-9' });
    expect(queryClient.getQueryData(queryKey(OTHER_CHANNEL))).toBeUndefined();
  });

  it('cancels a read in flight before writing: its stale answer cannot wipe the plaque', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const cancelQueries = vi.spyOn(queryClient, 'cancelQueries');

    await appendTaskToMessage(queryClient, CHANNEL, msg(1).id, plaque);

    // The same guard as replaceMessageInCache: the inflight read started before the task
    // existed, so its equal-version answer would overwrite the plaque without it.
    expect(cancelQueries).toHaveBeenCalledWith({ queryKey: queryKey() });
  });

  it('keeps the inflight read when the row is not loaded: nothing is written to protect', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(2)], hasMore: false }));
    const cancelQueries = vi.spyOn(queryClient, 'cancelQueries');

    await appendTaskToMessage(queryClient, CHANNEL, msg(1).id, plaque);

    // A late onCreated after jump-to-latest must not kill the fresh first read: nothing is
    // written without the row, and cancelling would strand the feed on the spinner.
    expect(cancelQueries).not.toHaveBeenCalled();
  });

  it('survives an edit of the message: the mutation answer never carries the plaques', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [{ ...msg(1), tasks: [plaque] }, msg(2)], hasMore: false }),
    );

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });

    const row =
      queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0]?.messages[0];
    expect(row?.body).toBe('edited');
    expect(row?.tasks).toEqual([plaque]);
  });

  it('keeps the thread line of an edited or deleted root (the answer carries no summary)', () => {
    const queryClient = createQueryClient({ retry: false });
    const thread = {
      replyCount: 3,
      lastReplyAt: '2026-11-30T10:05:00.000Z',
      recentReplierIds: [msg(1).authorId],
    };
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [{ ...msg(1), thread }], hasMore: false }),
    );

    applyMessageUpdatedEvent(queryClient, CHANNEL, { message: updated() });
    const read = () =>
      queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0]?.messages[0];
    expect(read()?.body).toBe('edited');
    expect(read()?.thread).toEqual(thread);

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted({ version: 3 }) });
    expect(read()?.deletedAt).not.toBeNull();
    expect(read()?.thread).toEqual(thread);
  });

  it('survives the soft delete of the message: the plaque links to the task, not to the text', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [{ ...msg(1), tasks: [plaque] }], hasMore: false }),
    );

    applyMessageDeletedEvent(queryClient, CHANNEL, { message: deleted() });

    const row =
      queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0]?.messages[0];
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.tasks).toEqual([plaque]);
  });
});

describe('live task plaques (UL-285)', () => {
  const plaque = { key: 'WEB-7', projectKey: 'WEB', title: 'Fix login', status: 'TODO' as const };
  const done = { ...plaque, status: 'DONE' as const };
  const SLUG = 'team';
  const channelDetailKey = [`/api/workspaces/${SLUG}/channels/${CHANNEL}`];

  function feedWithPlaque() {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(
      queryKey(),
      feedData({ messages: [{ ...msg(1), tasks: [plaque] }, msg(2)], hasMore: false }),
    );
    return queryClient;
  }

  const firstPage = (queryClient: ReturnType<typeof createQueryClient>) =>
    queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];

  it('adds the plaque of a task created from a message of this channel', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    await applyTaskCreatedEvent(queryClient, CHANNEL, {
      workspaceSlug: SLUG,
      channelId: CHANNEL,
      messageId: msg(1).id,
      task: plaque,
      version: 1,
    });

    expect(firstPage(queryClient)?.messages[0]?.tasks).toEqual([plaque]);
  });

  it('shows the new status on every plaque of the task in a channel of its workspace', () => {
    const queryClient = feedWithPlaque();
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });

    applyTaskUpdatedEvent(queryClient, CHANNEL, { workspaceSlug: SLUG, task: done, version: 2 });

    const page = firstPage(queryClient);
    expect(page?.messages[0]?.tasks).toEqual([done]);
    expect(page?.messages[1]?.tasks).toBeUndefined();
  });

  it('leaves the plaque alone for a task of the same key in another workspace', () => {
    const queryClient = feedWithPlaque();
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });

    applyTaskUpdatedEvent(queryClient, CHANNEL, { workspaceSlug: 'other', task: done, version: 2 });

    expect(firstPage(queryClient)?.messages[0]?.tasks).toEqual([plaque]);
  });

  it('ignores an invalid payload', () => {
    const queryClient = feedWithPlaque();
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyTaskUpdatedEvent(queryClient, CHANNEL, { task: { key: 'WEB-7' } });

    expect(firstPage(queryClient)?.messages[0]?.tasks).toEqual([plaque]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('drops an update older than one already applied', () => {
    const queryClient = feedWithPlaque();
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });
    const inProgress = { ...plaque, status: 'IN_PROGRESS' as const };

    applyTaskUpdatedEvent(queryClient, CHANNEL, { workspaceSlug: SLUG, task: done, version: 3 });
    applyTaskUpdatedEvent(queryClient, CHANNEL, {
      workspaceSlug: SLUG,
      task: inProgress,
      version: 2,
    });

    expect(firstPage(queryClient)?.messages[0]?.tasks).toEqual([done]);
  });

  it('keeps the feed object when the plaque already shows the update', () => {
    const queryClient = feedWithPlaque();
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });
    const before = queryClient.getQueryData(queryKey());

    applyTaskUpdatedEvent(queryClient, CHANNEL, { workspaceSlug: SLUG, task: plaque, version: 2 });

    expect(queryClient.getQueryData(queryKey())).toBe(before);
  });

  it('does not cancel a read of the feed in flight', () => {
    const queryClient = feedWithPlaque();
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });
    const cancel = vi.spyOn(queryClient, 'cancelQueries');

    applyTaskUpdatedEvent(queryClient, CHANNEL, { workspaceSlug: SLUG, task: done, version: 2 });

    expect(cancel).not.toHaveBeenCalled();
    expect(firstPage(queryClient)?.messages[0]?.tasks).toEqual([done]);
  });

  it('shows the updated plaque when the update arrives before the creation', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    queryClient.setQueryData(channelDetailKey, { id: CHANNEL });

    applyTaskUpdatedEvent(queryClient, CHANNEL, { workspaceSlug: SLUG, task: done, version: 2 });
    await applyTaskCreatedEvent(queryClient, CHANNEL, {
      workspaceSlug: SLUG,
      channelId: CHANNEL,
      messageId: msg(1).id,
      task: plaque,
      version: 1,
    });

    expect(firstPage(queryClient)?.messages[0]?.tasks).toEqual([done]);
  });
});
