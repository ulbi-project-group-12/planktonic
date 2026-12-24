import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ListChannelsResponse, ListDirectMessagesResponse } from '@app/contracts';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { server } from '@/shared/api-mocks-node';
import {
  createQueryClient,
  getAuthMeQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
  sessionStore,
  setAccessTokenProvider,
  setRefreshHandler,
} from '@/shared/api';
import { useKeepLeftMark, useMarkChannelEndRead, useSendChannelRead } from './read-state';
import { applyChannelMessage, applyChannelRead, findChannelUnread } from '../model/unread-cache';

const session = vi.hoisted(() => ({ generation: 1 }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSessionGeneration: () => session.generation,
}));

const CHANNEL_ID = '019a8f00-0000-7000-8000-0000000000c1';
const OTHER_ID = '019a8f00-0000-7000-8000-0000000000c2';
const SLUG = 'read-state-test';
const PEER = '019a8f00-0000-7000-8000-000000000004';

function channel(id: string, lastReadSeq: string, unreadCount: number) {
  return {
    id,
    name: id === CHANNEL_ID ? 'general' : 'random',
    description: '',
    type: 'PUBLIC' as const,
    archivedAt: null,
    lastReadSeq,
    unreadCount,
    mentionCount: 0,
  };
}

describe('useSendChannelRead (UL-229)', () => {
  afterEach(() => {
    server.resetHandlers();
  });

  it('posts the mark and writes the stored state into the cached lists', async () => {
    const marks: { channelId: string; seq: string }[] = [];
    server.use(
      http.post('*/api/channels/:channelId/read', async ({ params, request }) => {
        const { seq } = (await request.json()) as { seq: string };
        const channelId = String(params.channelId);
        marks.push({ channelId, seq });
        return HttpResponse.json({ channelId, lastReadSeq: seq, unreadCount: 0, mentionCount: 0 });
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [
      channel(CHANNEL_ID, '1', 4),
      channel(OTHER_ID, '0', 2),
    ]);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useSendChannelRead(), { wrapper });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);

    await result.current(CHANNEL_ID, '5');
    await waitFor(() => {
      expect(queryClient.getQueryData<ListChannelsResponse>(listKey)).toEqual([
        channel(CHANNEL_ID, '5', 0),
        channel(OTHER_ID, '0', 2),
      ]);
    });
    expect(marks).toEqual([{ channelId: CHANNEL_ID, seq: '5' }]);
  });

  it.each([
    ['loads the lists again when a message arrived while the mark was under way', true],
    ['trusts the reply about a message that arrived before the mark', false],
  ])('%s', async (_name, inFlight) => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 4)]);
    const arrive = () => {
      applyChannelMessage(queryClient, { channelId: CHANNEL_ID, seq: '15' });
    };
    server.use(
      http.post('*/api/channels/:channelId/read', () => {
        if (inFlight) arrive();
        return HttpResponse.json({
          channelId: CHANNEL_ID,
          lastReadSeq: '11',
          unreadCount: inFlight ? 3 : 4,
          mentionCount: 0,
        });
      }),
    );
    if (!inFlight) arrive();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSendChannelRead(), { wrapper });
    await result.current(CHANNEL_ID, '11');
    // 12..15: also when the server had counted before 15 (UL-796).
    expect(findChannelUnread(queryClient, CHANNEL_ID)).toMatchObject({
      lastReadSeq: '11',
      unreadCount: 4,
    });
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(inFlight);
  });

  it('does not count a message that came before the mark twice behind own ones', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    // 11..15, of which 13 is the user's own and unknown to this tab; then 16.
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 4)]);
    applyChannelMessage(queryClient, { channelId: CHANNEL_ID, seq: '16' });
    server.use(
      http.post('*/api/channels/:channelId/read', () =>
        HttpResponse.json({
          channelId: CHANNEL_ID,
          lastReadSeq: '11',
          unreadCount: 4,
          mentionCount: 0,
        }),
      ),
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSendChannelRead(), { wrapper });
    await result.current(CHANNEL_ID, '11');
    expect(findChannelUnread(queryClient, CHANNEL_ID)?.unreadCount).toBe(4);
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);
  });

  it("does not write a late reply into the next user's lists", async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData(getAuthMeQueryKey(), { id: PEER });
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 4)]);
    server.use(
      http.post('*/api/channels/:channelId/read', () => {
        // The reader signs out and someone else signs in while the mark is under way.
        queryClient.clear();
        queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '2', 9)]);
        return HttpResponse.json({
          channelId: CHANNEL_ID,
          lastReadSeq: '11',
          unreadCount: 3,
          mentionCount: 0,
        });
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSendChannelRead(), { wrapper });
    await result.current(CHANNEL_ID, '11');
    expect(findChannelUnread(queryClient, CHANNEL_ID)).toMatchObject({
      lastReadSeq: '2',
      unreadCount: 9,
    });
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
  });
});

describe('useKeepLeftMark (UL-837)', () => {
  afterEach(() => {
    sessionStore.setState({ accessToken: undefined });
    setAccessTokenProvider(undefined);
    setRefreshHandler(undefined);
    vi.restoreAllMocks();
  });

  it('hands the mark to the browser at once when the page is closed, and refreshes nothing', async () => {
    const queryClient = createQueryClient({ retry: false });
    sessionStore.setState({ accessToken: 'reader' });
    setAccessTokenProvider(() => sessionStore.getState().accessToken);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useKeepLeftMark(), { wrapper });
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 401 }));
    // A closing page may not live to get the new cookie, and the old one ends the session.
    const refresh = vi.fn().mockResolvedValue('unavailable');
    setRefreshHandler(refresh);
    result.current(CHANNEL_ID, '11', new TypeError('Failed to fetch'));
    window.dispatchEvent(new PageTransitionEvent('pagehide'));

    // No await: a closing page gets no other turn.
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe(`/api/channels/${CHANNEL_ID}/read`);
    expect(init).toMatchObject({ method: 'POST', keepalive: true, body: '{"seq":"11"}' });
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer reader');
    await new Promise((resolve) => setTimeout(resolve));
    expect(refresh).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('useMarkChannelEndRead (UL-788)', () => {
  afterEach(() => {
    server.resetHandlers();
  });

  function messagePage(seq: string) {
    return {
      messages: [
        {
          id: '10000000-0000-7000-8000-000000000042',
          seq,
          channelId: CHANNEL_ID,
          authorId: PEER,
          clientMsgId: '20000000-0000-7000-8000-000000000042',
          body: 'newest',
          createdAt: '2026-12-10T10:00:00.000Z',
          version: 1,
          editedAt: null,
          deletedAt: null,
          deletedByModerator: false,
        },
      ],
      hasMore: true,
    };
  }

  it('reads the newest seq fresh, marks it, and applies the returned server state', async () => {
    const marks: string[] = [];
    server.use(
      http.get('*/api/channels/:channelId/messages', () => HttpResponse.json(messagePage('42'))),
      http.post('*/api/channels/:channelId/read', async ({ request }) => {
        const { seq } = (await request.json()) as { seq: string };
        marks.push(seq);
        return HttpResponse.json({
          channelId: CHANNEL_ID,
          lastReadSeq: seq,
          unreadCount: 0,
          mentionCount: 0,
        });
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 32)]);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useMarkChannelEndRead(), { wrapper });
    const reset = result.current.reset;

    result.current.mutate({ channelId: CHANNEL_ID });
    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });
    expect(result.current.reset).toBe(reset);
    expect(marks).toEqual(['42']);
    expect(queryClient.getQueryData<ListChannelsResponse>(listKey)?.[0]).toMatchObject({
      lastReadSeq: '42',
      unreadCount: 0,
    });
  });

  it.each([
    ['the end of the loaded feed', { loadedEnd: '42' }, '42'],
    ['the newest live message when the feed does not have the end', { live: '42' }, '42'],
    ['the newer of the two', { loadedEnd: '41', live: '42' }, '42'],
    ['the pointer plus the count when the feed has no newer row', {}, '42'],
    ['the pointer plus the count when a cached page ends before it', { loadedEnd: '20' }, '42'],
    ['the pointer plus the count when the live message was read since', { live: '9' }, '42'],
  ] as [string, { loadedEnd?: string; live?: string }, string][])(
    'marks up to %s, not what arrives during the requests',
    async (_name, { loadedEnd, live }, expected) => {
      const marks: string[] = [];
      const queryClient = createQueryClient({ retry: false });
      const listKey = getChannelListQueryKey('team', 'WEB');
      queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 32)]);
      if (live) applyChannelMessage(queryClient, { channelId: CHANNEL_ID, seq: live });
      server.use(
        http.get('*/api/channels/:channelId/messages', () => {
          // 43..45 arrive while the answer is on its way.
          for (const seq of ['43', '44', '45']) {
            applyChannelMessage(queryClient, { channelId: CHANNEL_ID, seq });
          }
          return HttpResponse.json(messagePage('45'));
        }),
        http.post('*/api/channels/:channelId/read', async ({ request }) => {
          const { seq } = (await request.json()) as { seq: string };
          marks.push(seq);
          return HttpResponse.json({
            channelId: CHANNEL_ID,
            lastReadSeq: seq,
            unreadCount: 45 - Number(seq),
            mentionCount: 0,
          });
        }),
      );
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useMarkChannelEndRead(), { wrapper });

      result.current.mutate({ channelId: CHANNEL_ID, loadedEnd });
      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true);
      });
      expect(marks).toEqual([expected]);
      expect(findChannelUnread(queryClient, CHANNEL_ID)).toMatchObject({
        lastReadSeq: expected,
        unreadCount: 45 - Number(expected),
      });
    },
  );

  /** A press in a channel whose end moves to `newest` while the lookup is on its way. */
  function pressable(queryClient: ReturnType<typeof createQueryClient>, newest: () => string) {
    const marks: string[] = [];
    server.use(
      http.get('*/api/channels/:channelId/messages', () =>
        HttpResponse.json(messagePage(newest())),
      ),
      http.post('*/api/channels/:channelId/read', async ({ request }) => {
        const { seq } = (await request.json()) as { seq: string };
        marks.push(seq);
        return HttpResponse.json({
          channelId: CHANNEL_ID,
          lastReadSeq: seq,
          unreadCount: Number(newest()) - Number(seq),
          mentionCount: 0,
        });
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useMarkChannelEndRead(), { wrapper });
    return {
      marks,
      press: (loadedEnd?: string) =>
        result.current.mutateAsync({ channelId: CHANNEL_ID, loadedEnd }),
    };
  }

  it('leaves what own messages hide from the count to a second press', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    // 11..60, ten of them the user's own: the pointer and the count prove only 50.
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 40)]);
    const { marks, press } = pressable(queryClient, () => '60');
    await expect(press()).resolves.toEqual({ complete: false });
    // Nothing but the remembered answer says that the channel reaches 60.
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '50', 2)]);
    await expect(press()).resolves.toEqual({ complete: true });
    expect(marks).toEqual(['50', '60']);
  });

  it('is not complete when a message came after the lookup', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 40)]);
    const ends = ['50', '51', '51'];
    const { marks, press } = pressable(queryClient, () => ends.shift() ?? '51');
    await expect(press()).resolves.toEqual({ complete: false });
    expect(marks).toEqual(['50']);
  });

  it('after a failed mark still leaves out what the person was not told of', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 40)]);
    // 51..53 are there, but this tab got no event of them and still shows 40.
    const { marks, press } = pressable(queryClient, () => '53');
    server.use(
      http.post('*/api/channels/:channelId/read', () => HttpResponse.json({}, { status: 503 }), {
        once: true,
      }),
    );
    await expect(press()).rejects.toThrow();
    await expect(press()).resolves.toEqual({ complete: false });
    expect(marks).toEqual(['50']);
  });

  it.each([
    ['a message came after the server had counted', 0, '43', false],
    ['an older api sends no count, which proves nothing', undefined, undefined, undefined],
    ['an older api sends no count and a message came', undefined, '43', false],
  ])(
    'says whether the whole channel is read when %s',
    async (_name, unreadCount, live, complete) => {
      const queryClient = createQueryClient({ retry: false });
      const listKey = getChannelListQueryKey('team', 'WEB');
      queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 32)]);
      const { press } = pressable(queryClient, () => '42');
      server.use(
        http.post('*/api/channels/:channelId/read', () => {
          if (live) applyChannelMessage(queryClient, { channelId: CHANNEL_ID, seq: live });
          return HttpResponse.json({ channelId: CHANNEL_ID, lastReadSeq: '42', unreadCount });
        }),
      );
      await expect(press()).resolves.toEqual({ complete });
    },
  );

  it('remembers the end it has read from the server for the next press', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 40)]);
    const { marks, press } = pressable(queryClient, () => '60');
    // Eight of 51..60 are own, so the count of this reply reaches only to 52.
    server.use(
      http.post(
        '*/api/channels/:channelId/read',
        () =>
          HttpResponse.json({
            channelId: CHANNEL_ID,
            lastReadSeq: '50',
            unreadCount: 2,
            mentionCount: 0,
          }),
        { once: true },
      ),
    );
    await expect(press()).resolves.toEqual({ complete: false });
    await expect(press()).resolves.toEqual({ complete: true });
    expect(marks).toEqual(['60']);
  });

  it('remembers nothing for whoever signed in while the mark was under way', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 40)]);
    const { marks, press } = pressable(queryClient, () => '60');
    server.use(
      http.post(
        '*/api/channels/:channelId/read',
        () => {
          session.generation += 1;
          queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 5)]);
          return HttpResponse.json({
            channelId: CHANNEL_ID,
            lastReadSeq: '50',
            unreadCount: 10,
            mentionCount: 0,
          });
        },
        { once: true },
      ),
    );
    await expect(press()).rejects.toThrow('The session that asked for the mark has ended');
    // The answer is not in the lists either, and they are asked for again.
    expect(findChannelUnread(queryClient, CHANNEL_ID)).toMatchObject({ lastReadSeq: '10' });
    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    // The next user is not marked up to 60, which only the one before had been shown.
    await press();
    expect(marks).not.toContain('60');
  });

  it('never marks beyond the newest message of the server', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 40)]);
    const { marks, press } = pressable(queryClient, () => '45');
    await expect(press()).resolves.toEqual({ complete: true });
    expect(marks).toEqual(['45']);
  });

  it('does not take a count this tab has changed itself for proof', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 5)]);
    // An api without counts: the pointer moves on and the count stays, too high by two.
    applyChannelRead(queryClient, { channelId: CHANNEL_ID, lastReadSeq: '12' });
    expect(findChannelUnread(queryClient, CHANNEL_ID)).toMatchObject({ unreadCount: 5 });
    const { marks, press } = pressable(queryClient, () => '16');
    await expect(press()).resolves.toEqual({ complete: false });
    expect(marks).toEqual(['15']);
  });

  it('takes the count of a read in another tab for proof', async () => {
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 5)]);
    applyChannelRead(queryClient, { channelId: CHANNEL_ID, lastReadSeq: '12', unreadCount: 8 });
    const { marks, press } = pressable(queryClient, () => '21');
    await press();
    expect(marks).toEqual(['20']);
  });

  it('marks nothing when nothing is proven beyond the pointer, and the rest with the next press', async () => {
    const queryClient = createQueryClient({ retry: false });
    const { marks, press } = pressable(queryClient, () => '21');
    await expect(press()).resolves.toEqual({ complete: false });
    expect(marks).toEqual([]);
    await expect(press()).resolves.toEqual({ complete: true });
    expect(marks).toEqual(['21']);
  });

  it('marks nothing for whoever signed in while the newest message was being read', async () => {
    const marks: string[] = [];
    server.use(
      http.get('*/api/channels/:channelId/messages', () => {
        session.generation += 1;
        return HttpResponse.json(messagePage('42'));
      }),
      http.post('*/api/channels/:channelId/read', () => {
        marks.push('sent');
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useMarkChannelEndRead(), { wrapper });

    result.current.mutate({ channelId: CHANNEL_ID });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(marks).toEqual([]);
  });

  it.each(['GET', 'POST'])(
    'fails at once when the %s finds no network, and marks nothing once it is back',
    async (failing) => {
      let newest = '42';
      let online = false;
      const requests: string[] = [];
      server.use(
        http.get('*/api/channels/:channelId/messages', () => {
          requests.push('GET');
          return failing === 'GET' && !online
            ? HttpResponse.error()
            : HttpResponse.json(messagePage(newest));
        }),
        http.post('*/api/channels/:channelId/read', async ({ request }) => {
          const { seq } = (await request.json()) as { seq: string };
          requests.push(`POST ${seq}`);
          return online
            ? HttpResponse.json({
                channelId: CHANNEL_ID,
                lastReadSeq: seq,
                unreadCount: 0,
                mentionCount: 0,
              })
            : HttpResponse.error();
        }),
      );
      const queryClient = createQueryClient();
      const listKey = getChannelListQueryKey('team', 'WEB');
      queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 32)]);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      );
      const { result } = renderHook(() => useMarkChannelEndRead(), { wrapper });
      onlineManager.setOnline(false);
      try {
        result.current.mutate({ channelId: CHANNEL_ID });
        await waitFor(() => {
          expect(result.current.isError).toBe(true);
        });
        // A message arrives after the press, then the network is back.
        newest = '43';
        online = true;
        onlineManager.setOnline(true);
        await queryClient.resumePausedMutations();
        expect(result.current.isError).toBe(true);
        expect(requests).toEqual(failing === 'GET' ? ['GET'] : ['GET', 'POST 42']);
      } finally {
        onlineManager.setOnline(true);
      }
    },
  );

  it('a failed explicit mark changes no cached pointer or count', async () => {
    server.use(
      http.get('*/api/channels/:channelId/messages', () => HttpResponse.json(messagePage('42'))),
      http.post('*/api/channels/:channelId/read', () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [channel(CHANNEL_ID, '10', 7)]);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useMarkChannelEndRead(), { wrapper });

    result.current.mutate({ channelId: CHANNEL_ID });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(queryClient.getQueryData<ListChannelsResponse>(listKey)?.[0]).toMatchObject({
      lastReadSeq: '10',
      unreadCount: 7,
    });
  });
});

describe('findChannelUnread (UL-233)', () => {
  function withDirectMessage(channelId: string) {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData<ListDirectMessagesResponse>(
      getChannelListDirectMessagesQueryKey(SLUG),
      [
        {
          channelId,
          peer: { userId: PEER, name: 'Boris', active: true },
          lastReadSeq: '7',
          unreadCount: 3,
          mentionCount: 1,
        },
      ],
    );
    return queryClient;
  }

  it('reads the channel from whichever list has it, case-insensitively', () => {
    const queryClient = withDirectMessage(CHANNEL_ID.toUpperCase());
    const expected = { lastReadSeq: '7', unreadCount: 3, mentionCount: 1 };
    expect(findChannelUnread(queryClient, CHANNEL_ID, SLUG)).toEqual(expected);
    expect(findChannelUnread(queryClient, CHANNEL_ID)).toEqual(expected);
  });

  it('is undefined for a channel no loaded list has, and for another workspace', () => {
    const queryClient = withDirectMessage(CHANNEL_ID);
    expect(findChannelUnread(queryClient, OTHER_ID, SLUG)).toBeUndefined();
    expect(findChannelUnread(queryClient, CHANNEL_ID, 'other-workspace')).toBeUndefined();
  });
});
