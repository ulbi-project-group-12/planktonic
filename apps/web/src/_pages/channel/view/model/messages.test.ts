import type { InfiniteData } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { act, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { createElement } from 'react';
import { MESSAGE_NEW_EVENT, type MessageResponse } from '@app/contracts';
import {
  applyMessageNewEvent,
  CHANNEL_MESSAGES_LIMIT,
  CHANNEL_MESSAGES_MAX_PAGES,
  returnToLatestMessages,
  messagesQueryKey,
  subscribeToChannelMessages,
  useChannelMessages,
  useEditMessage,
  useSendMessage,
  useDeleteMessage,
} from './messages';
import { createQueryClient, type MessagesList200, type AppSocket } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';
const AUTHOR = '00000000-0000-7000-8000-000000000003';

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
    ...overrides,
  };
}

function queryKey(channelId = CHANNEL) {
  return messagesQueryKey(channelId);
}

function feedData(page: MessagesList200): InfiniteData<MessagesList200, null> {
  return { pages: [page], pageParams: [null] };
}

function fakeSocket() {
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const socket = {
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
  } as unknown as Pick<AppSocket, 'on' | 'off'>;
  const emit = (event: string, payload?: unknown) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  };
  return {
    socket,
    fire(payload: unknown) {
      emit(MESSAGE_NEW_EVENT, payload);
    },
    emit,
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

describe('applyMessageNewEvent', () => {
  it('appends a live message to the cached newest page, once for a repeated event', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    const first = { message: msg(2) };
    applyMessageNewEvent(queryClient, CHANNEL, first);
    applyMessageNewEvent(queryClient, CHANNEL, first);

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

    applyMessageNewEvent(queryClient, CHANNEL, { message: live });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages).toHaveLength(2);
    expect(page?.messages.at(-1)).toEqual(live);
  });

  it('ignores other channels and invalid payloads', () => {
    const queryClient = createQueryClient({ retry: false });
    const original = { messages: [msg(1)], hasMore: false };
    queryClient.setQueryData(queryKey(), feedData(original));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(2, { channelId: OTHER_CHANNEL }) });
    applyMessageNewEvent(queryClient, CHANNEL, { nope: true });

    expect(queryClient.getQueryData(queryKey())).toEqual(feedData(original));
    warn.mockRestore();
  });

  it('refetches when a live seq shows that an event was lost', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) });

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
  });
});

function MessagesProbe({
  observe,
}: {
  observe?: (feed: ReturnType<typeof useChannelMessages>) => void;
}) {
  const feed = useChannelMessages(CHANNEL);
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
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(newest) });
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
        applyMessageNewEvent(queryClient, CHANNEL, { message: msg(53) });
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
        applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) });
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

  it('rebuilds history when the latest page starts beyond the contiguous live range', async () => {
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
    server.use(
      http.get(`*/api/channels/${CHANNEL}/messages`, ({ request }) => {
        const beforeSeq = new URL(request.url).searchParams.get('beforeSeq');
        reads(beforeSeq);
        const end = beforeSeq === null ? 202 : Number(beforeSeq) - 1;
        return HttpResponse.json({ messages: range(end - 49, end), hasMore: true });
      }),
    );
    renderWithApi(createElement(MessagesProbe), { queryClient });

    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(202) });
    });

    await waitFor(() => {
      const feed = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey());
      expect(feed?.pages.toReversed().flatMap((page) => page.messages)).toEqual(range(103, 202));
    });
    expect(reads).toHaveBeenLastCalledWith('153');

    const readCount = reads.mock.calls.length;
    act(() => {
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(203) });
    });
    expect(queryClient.getQueryState(queryKey())?.fetchStatus).toBe('idle');
    expect(reads).toHaveBeenCalledTimes(readCount);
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
          applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) });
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
          applyMessageNewEvent(queryClient, CHANNEL, { message: msg(seq) });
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
      applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) });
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
});

describe('useSendMessage', () => {
  let send: ReturnType<typeof useSendMessage> | undefined;
  function SendProbe() {
    send = useSendMessage(CHANNEL);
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

  it('reads the page again when its own seq shows a message it never got', async () => {
    const { queryClient } = await sendAnswered(msg(3), [msg(1)]);

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1', '3']);
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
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
    applyMessageNewEvent(queryClient, CHANNEL, { message: msg(3) });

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
});

describe('subscribeToChannelMessages', () => {
  it('subscribes once, handles the event, and removes only its own listeners', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [], hasMore: false }));
    const { socket, fire, listenerCount } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    fire({ message: msg(1) });
    unsubscribe();
    fire({ message: msg(2) });

    const page = queryClient.getQueryData<InfiniteData<MessagesList200>>(queryKey())?.pages[0];
    expect(page?.messages.map((message) => message.seq)).toEqual(['1']);
    expect(socket.on).toHaveBeenCalledWith(MESSAGE_NEW_EVENT, expect.any(Function));
    expect(listenerCount()).toBe(0);
  });

  it('refetches a cached page when the subscription starts, even a fresh one', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(false);
    const { socket } = fakeSocket();

    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);

    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('refetches the page on every connect while subscribed, the first one included', async () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    const { socket, emit } = fakeSocket();
    const unsubscribe = subscribeToChannelMessages(CHANNEL, queryClient, socket);
    // Subscribing reads the page again (see the next test); start from a valid page.
    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));

    // The first connect after the page loaded: a message saved before the socket joined the
    // channel room never comes as an event.
    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });

    queryClient.setQueryData(queryKey(), feedData({ messages: [msg(1)], hasMore: false }));
    emit('disconnect');
    emit('connect');
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKey())?.isInvalidated).toBe(true);
    });
    unsubscribe();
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
