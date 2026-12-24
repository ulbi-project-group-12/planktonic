import type { QueryClient } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type GetThreadResponse,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  type ThreadReplyResponse,
  type ThreadSummary,
} from '@app/contracts';
import { createQueryClient, runCatchUp, sessionStore, threadsList } from '@/shared/api';
import { messagesQueryKey } from './messages';
import { startTestSession } from '@/shared/lib/testing';
import {
  applyReply,
  applyThreadReplyChangedEvent,
  applyThreadReplyNewEvent,
  catchUpThread,
  closeThread,
  loadThreadToEnd,
  openThread,
  selectThread,
  subscribeToThreadEvents,
  type ThreadData,
  threadDraftKey,
  threadQueryKey,
  useOpenThread,
} from './thread';

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    threadsList: vi.fn(),
    runCatchUp: vi.fn((task: () => Promise<void>) => task()),
  };
});

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const OTHER_CHANNEL = '00000000-0000-7000-8000-000000000002';
const ROOT = '00000000-0000-7000-8000-000000000003';

const root: GetThreadResponse['root'] = {
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: '00000000-0000-7000-8000-000000000004',
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'root',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

function reply(threadSeq: number, overrides: Partial<ThreadReplyResponse> = {}) {
  return {
    ...root,
    seq: undefined,
    id: `00000000-0000-7000-8000-0000000001${String(threadSeq).padStart(2, '0')}`,
    clientMsgId: `019a8f00-0000-7000-8000-0000000001${String(threadSeq).padStart(2, '0')}`,
    body: `reply ${String(threadSeq)}`,
    parentId: ROOT,
    threadSeq,
    ...overrides,
  } as ThreadReplyResponse;
}

function data(pages: { replies: ThreadReplyResponse[]; hasMore: boolean }[]): ThreadData {
  return {
    pages: pages.map((page) => ({ root, ...page })),
    pageParams: pages.map((_, index) => index * 2),
  };
}

afterEach(() => {
  closeThread();
  vi.mocked(threadsList).mockReset();
  vi.mocked(runCatchUp).mockClear();
});

describe('open thread store', () => {
  it('answers only for the channel the thread was opened in', () => {
    const here = renderHook(() => useOpenThread(CHANNEL));
    const there = renderHook(() => useOpenThread(OTHER_CHANNEL));

    act(() => {
      openThread(CHANNEL, ROOT);
    });

    expect(here.result.current).toBe(ROOT);
    expect(there.result.current).toBeNull();
    act(() => {
      closeThread();
    });
    expect(here.result.current).toBeNull();
  });

  it('keeps the reply draft apart from the channel draft', () => {
    expect(threadDraftKey(ROOT)).not.toBe(ROOT);
    expect(threadDraftKey(ROOT)).toBe(`thread:${ROOT}`);
  });
});

describe('selectThread', () => {
  it('returns the root and the replies of all pages oldest first, each once', () => {
    const view = selectThread(
      data([
        { replies: [reply(1), reply(2)], hasMore: true },
        { replies: [reply(2), reply(3)], hasMore: false },
      ]),
    );

    expect(view?.root.id).toBe(ROOT);
    expect(view?.replies.map((item) => item.threadSeq)).toEqual([1, 2, 3]);
  });
});

describe('applyReply', () => {
  function cached(pages: { replies: ThreadReplyResponse[]; hasMore: boolean }[]) {
    const queryClient = createQueryClient();
    queryClient.setQueryData(threadQueryKey(CHANNEL, ROOT), data(pages));
    return queryClient;
  }

  const read = (queryClient: QueryClient) =>
    queryClient.getQueryData<ThreadData>(threadQueryKey(CHANNEL, ROOT));

  it('appends a new reply to the last page and keeps pages and pageParams aligned', () => {
    const queryClient = cached([{ replies: [reply(1)], hasMore: false }]);

    applyReply(queryClient, CHANNEL, reply(2));

    const result = read(queryClient);
    expect(result?.pages).toHaveLength(1);
    expect(result?.pageParams).toEqual([0]);
    expect(result?.pages[0]?.replies.map((item) => item.threadSeq)).toEqual([1, 2]);
  });

  it('replaces an existing copy in its page, but never with an older version', () => {
    const queryClient = cached([
      { replies: [reply(1, { version: 2, body: 'edited' })], hasMore: false },
    ]);

    applyReply(queryClient, CHANNEL, reply(1, { version: 1, body: 'stale' }));
    expect(read(queryClient)?.pages[0]?.replies[0]?.body).toBe('edited');

    applyReply(queryClient, CHANNEL, reply(1, { version: 3, body: '', deletedAt: root.createdAt }));
    expect(read(queryClient)?.pages[0]?.replies[0]).toMatchObject({ version: 3, body: '' });
    expect(read(queryClient)?.pages[0]?.replies).toHaveLength(1);
  });

  it('never replaces a tombstone, whatever its version, with a live copy', () => {
    const tombstone = reply(1, { version: 2, body: '', deletedAt: root.createdAt });
    const queryClient = cached([{ replies: [tombstone], hasMore: false }]);

    applyReply(queryClient, CHANNEL, reply(1, { version: 2, body: 'live' }));

    expect(read(queryClient)?.pages[0]?.replies).toEqual([tombstone]);
  });

  it('keeps the tasks for a copy that does not carry them, not for one from a read', () => {
    const tasks = [{ key: 'WEB-1', projectKey: 'WEB', title: 'Task', status: 'TODO' as const }];
    const queryClient = cached([{ replies: [reply(1, { tasks })], hasMore: false }]);

    applyReply(queryClient, CHANNEL, reply(1));
    expect(read(queryClient)?.pages[0]?.replies).toEqual([reply(1, { tasks })]);

    applyReply(queryClient, CHANNEL, reply(1), true);
    expect(read(queryClient)?.pages[0]?.replies).toEqual([reply(1)]);
  });

  it('does not append past unloaded pages, and creates no cache for a closed thread', () => {
    const queryClient = cached([{ replies: [reply(1)], hasMore: true }]);

    applyReply(queryClient, CHANNEL, reply(5));
    expect(read(queryClient)?.pages[0]?.replies).toHaveLength(1);

    const empty = createQueryClient();
    applyReply(empty, CHANNEL, reply(1));
    expect(empty.getQueryData(threadQueryKey(CHANNEL, ROOT))).toBeUndefined();
  });
});

describe('live thread events (UL-245)', () => {
  const summary = (replyCount: number): ThreadSummary => ({
    replyCount,
    lastReplyAt: '2026-12-10T10:05:00.000Z',
    recentReplierIds: [root.authorId],
  });

  function withThreadAndFeed(replies: ThreadReplyResponse[], hasMore = false) {
    const queryClient = createQueryClient();
    queryClient.setQueryData(threadQueryKey(CHANNEL, ROOT), data([{ replies, hasMore }]));
    queryClient.setQueryData(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [root], hasMore: false }],
      pageParams: [null],
    });
    return queryClient;
  }

  const threadOf = (queryClient: QueryClient) =>
    queryClient.getQueryData<ThreadData>(threadQueryKey(CHANNEL, ROOT));
  const feedRootOf = (queryClient: QueryClient) =>
    queryClient.getQueryData<{ pages: { messages: (typeof root)[] }[] }>(messagesQueryKey(CHANNEL))
      ?.pages[0]?.messages[0];

  it('appends a new reply and puts the summary on the root in the thread and in the feed', () => {
    const queryClient = withThreadAndFeed([reply(1)]);

    const gap = applyThreadReplyNewEvent(queryClient, CHANNEL, {
      reply: reply(2),
      thread: summary(2),
    });

    expect(gap).toBeNull();
    expect(threadOf(queryClient)?.pages[0]?.replies.map((item) => item.threadSeq)).toEqual([1, 2]);
    expect(threadOf(queryClient)?.pages[0]?.root.thread).toEqual(summary(2));
    expect(feedRootOf(queryClient)?.thread).toEqual(summary(2));
  });

  it('shows the same reply once when the event and the POST answer both arrive', () => {
    const queryClient = withThreadAndFeed([reply(1)]);

    applyReply(queryClient, CHANNEL, reply(2));
    applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(2), thread: summary(2) });

    expect(threadOf(queryClient)?.pages[0]?.replies).toHaveLength(2);
  });

  it('keeps the greater replyCount when summaries arrive out of order', () => {
    const queryClient = withThreadAndFeed([reply(1)]);

    applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(3), thread: summary(3) });
    applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(2), thread: summary(2) });

    expect(feedRootOf(queryClient)?.thread?.replyCount).toBe(3);
    expect(threadOf(queryClient)?.pages[0]?.root.thread?.replyCount).toBe(3);
    const view = selectThread(threadOf(queryClient)!);
    expect(view?.replies.map((item) => item.threadSeq)).toEqual([1, 2, 3]);
  });

  it('gives the root the newest summary, not that of the last page', () => {
    const pages = [
      { root: { ...root, thread: summary(3) }, replies: [reply(1)], hasMore: true },
      { root: { ...root, thread: summary(2) }, replies: [reply(2)], hasMore: false },
    ];

    expect(selectThread({ pages, pageParams: [0, 1] })?.root.thread).toEqual(summary(3));
  });

  it('updates the feed line of a root whose thread is not open, and creates no thread cache', () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(messagesQueryKey(CHANNEL), {
      pages: [{ messages: [root], hasMore: false }],
      pageParams: [null],
    });

    applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(1), thread: summary(1) });

    expect(feedRootOf(queryClient)?.thread).toEqual(summary(1));
    expect(threadOf(queryClient)).toBeUndefined();
  });

  it('ignores another channel and an invalid payload', () => {
    const queryClient = withThreadAndFeed([reply(1)]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    applyThreadReplyNewEvent(queryClient, OTHER_CHANNEL, { reply: reply(2), thread: summary(2) });
    applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(2) });

    expect(threadOf(queryClient)?.pages[0]?.replies).toHaveLength(1);
    expect(feedRootOf(queryClient)?.thread).toBeUndefined();
    warn.mockRestore();
  });

  it('reports a threadSeq gap in a fully loaded thread', () => {
    const queryClient = withThreadAndFeed([reply(1)]);

    expect(
      applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(3), thread: summary(3) }),
    ).toBe(ROOT);
  });

  it('keeps reporting the gap until the hole is filled, even for the next number', () => {
    const queryClient = withThreadAndFeed([reply(1)]);

    applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(3), thread: summary(3) });

    expect(
      applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(4), thread: summary(4) }),
    ).toBe(ROOT);
  });

  it('replaces an edited or deleted reply in place', () => {
    const queryClient = withThreadAndFeed([reply(1), reply(2)]);

    applyThreadReplyChangedEvent(queryClient, CHANNEL, {
      reply: reply(1, { body: 'edited', version: 2 }),
    });
    applyThreadReplyChangedEvent(queryClient, CHANNEL, {
      reply: reply(2, { body: '', version: 2, deletedAt: root.createdAt }),
    });

    const replies = threadOf(queryClient)?.pages[0]?.replies;
    expect(replies?.map((item) => item.body)).toEqual(['edited', '']);
    expect(replies?.[1]?.deletedAt).toBe(root.createdAt);
  });

  it('catches up the replies after the last threadSeq, page by page, with the root', async () => {
    const queryClient = withThreadAndFeed([reply(1)]);
    vi.mocked(threadsList)
      .mockResolvedValueOnce({
        root: { ...root, thread: summary(3) },
        replies: [reply(2)],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        root: { ...root, thread: summary(3) },
        replies: [reply(3)],
        hasMore: false,
      });

    await catchUpThread(queryClient, CHANNEL, ROOT);

    expect(vi.mocked(threadsList).mock.calls.map((call) => call[2])).toEqual([
      { afterThreadSeq: '1', limit: '50' },
      { afterThreadSeq: '2', limit: '50' },
    ]);
    expect(threadOf(queryClient)?.pages[0]?.replies.map((item) => item.threadSeq)).toEqual([
      1, 2, 3,
    ]);
    expect(feedRootOf(queryClient)?.thread).toEqual(summary(3));
  });

  it('has nothing to catch up for an uncached thread', async () => {
    await catchUpThread(createQueryClient(), CHANNEL, ROOT);

    expect(threadsList).not.toHaveBeenCalled();
  });

  it('learns only the number of replies for a thread with pages left to load', async () => {
    const queryClient = withThreadAndFeed([reply(1)], true);
    vi.mocked(threadsList).mockResolvedValue({
      root: { ...root, thread: summary(4) },
      replies: [reply(2)],
      hasMore: true,
    });

    await catchUpThread(queryClient, CHANNEL, ROOT);

    expect(vi.mocked(threadsList).mock.calls.map((call) => call[2])).toEqual([
      { afterThreadSeq: '1', limit: '1' },
    ]);
    const view = selectThread(threadOf(queryClient)!);
    expect(view?.root.thread).toEqual(summary(4));
    expect(view?.replies.map((item) => item.threadSeq)).toEqual([1]);
    expect(feedRootOf(queryClient)?.thread).toEqual(summary(4));
  });

  it('subscribes to the three events, catches up on a gap and unsubscribes', async () => {
    const queryClient = withThreadAndFeed([reply(1)]);
    const handlers = new Map<string, (payload: unknown) => void>();
    const socket = {
      on: vi.fn((event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
      }),
      off: vi.fn(),
    };
    vi.mocked(threadsList).mockResolvedValue({
      root: { ...root, thread: summary(3) },
      replies: [reply(2), reply(3)],
      hasMore: false,
    });

    const unsubscribe = subscribeToThreadEvents(
      CHANNEL,
      queryClient,
      socket as unknown as Parameters<typeof subscribeToThreadEvents>[2],
    );
    expect([...handlers.keys()]).toEqual([
      THREAD_REPLY_NEW_EVENT,
      THREAD_REPLY_UPDATED_EVENT,
      THREAD_REPLY_DELETED_EVENT,
    ]);

    handlers.get(THREAD_REPLY_NEW_EVENT)?.({ reply: reply(3), thread: summary(3) });
    await vi.waitFor(() => {
      expect(runCatchUp).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(threadsList).toHaveBeenCalledWith(CHANNEL, ROOT, {
        afterThreadSeq: '1',
        limit: '50',
      });
    });
    await vi.waitFor(() => {
      const view = selectThread(threadOf(queryClient)!);
      expect(view?.replies.map((item) => item.threadSeq)).toEqual([1, 2, 3]);
    });

    unsubscribe();
    expect(socket.off).toHaveBeenCalledTimes(3);
  });
});

describe('own replies in the cache (review fixes)', () => {
  function cached(pages: { replies: ThreadReplyResponse[]; hasMore: boolean }[]) {
    const queryClient = createQueryClient();
    queryClient.setQueryData(threadQueryKey(CHANNEL, ROOT), data(pages));
    return queryClient;
  }

  const read = (queryClient: QueryClient) =>
    queryClient.getQueryData<ThreadData>(threadQueryKey(CHANNEL, ROOT));

  it('counts a new reply on the root of every page, the newest author first', () => {
    const queryClient = cached([
      { replies: [reply(1)], hasMore: true },
      { replies: [reply(2)], hasMore: false },
    ]);
    const author = '00000000-0000-7000-8000-000000000009';

    applyReply(queryClient, CHANNEL, reply(3, { authorId: author }));

    for (const page of read(queryClient)?.pages ?? []) {
      expect(page.root.thread).toMatchObject({
        replyCount: 3,
        recentReplierIds: [author],
      });
    }
  });

  it('does not lower the count for an older reply, and counts one past the loaded pages', () => {
    const queryClient = cached([{ replies: [reply(1)], hasMore: true }]);

    applyReply(queryClient, CHANNEL, reply(60));
    applyReply(queryClient, CHANNEL, reply(2));

    const page = read(queryClient)?.pages[0];
    expect(page?.root.thread?.replyCount).toBe(60);
    expect(page?.replies).toHaveLength(1);
  });

  it('loads the remaining pages to the end with their pageParams', async () => {
    const queryClient = cached([{ replies: [reply(1)], hasMore: true }]);
    vi.mocked(threadsList)
      .mockResolvedValueOnce({ root, replies: [reply(2)], hasMore: true })
      .mockResolvedValueOnce({ root, replies: [reply(3)], hasMore: false });

    await loadThreadToEnd(queryClient, CHANNEL, ROOT);

    expect(vi.mocked(threadsList).mock.calls.map((call) => call[2])).toEqual([
      { afterThreadSeq: '1', limit: '50' },
      { afterThreadSeq: '2', limit: '50' },
    ]);
    const result = read(queryClient);
    expect(result?.pageParams).toEqual([0, 1, 2]);
    expect(result && selectThread(result)?.replies.map((item) => item.threadSeq)).toEqual([
      1, 2, 3,
    ]);
  });

  it('stops when the server has nothing past the end, whatever the count says', async () => {
    const queryClient = cached([{ replies: [reply(1)], hasMore: false }]);
    applyReply(queryClient, CHANNEL, reply(3));
    vi.mocked(threadsList)
      .mockResolvedValueOnce({ root, replies: [reply(3)], hasMore: false })
      // Fails the test: without its guard the loop would never end.
      .mockRejectedValue(new Error('asked again'));

    await loadThreadToEnd(queryClient, CHANNEL, ROOT);

    expect(threadsList).toHaveBeenCalledTimes(1);
  });

  it('reads the hole that a re-read has left before the last page', async () => {
    const queryClient = cached([{ replies: [reply(1), reply(2)], hasMore: true }]);
    // The re-read dropped 3 and 4 while the page after them was on its way.
    queryClient.setQueryData<ThreadData>(threadQueryKey(CHANNEL, ROOT), (current) => ({
      pages: [
        ...current!.pages,
        { root: { ...root, thread: undefined }, replies: [reply(5)], hasMore: false },
      ],
      pageParams: [0, 4],
    }));
    applyReply(queryClient, CHANNEL, reply(6));
    vi.mocked(threadsList)
      .mockResolvedValueOnce({ root, replies: [reply(3), reply(4)], hasMore: true })
      .mockResolvedValueOnce({ root, replies: [reply(5), reply(6)], hasMore: false })
      .mockRejectedValue(new Error('asked again'));

    await loadThreadToEnd(queryClient, CHANNEL, ROOT);

    expect(selectThread(read(queryClient)!)?.replies.map((item) => item.threadSeq)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
  });

  describe('when the session ends while a page is on its way', () => {
    const page = (replies: ThreadReplyResponse[], hasMore: boolean): GetThreadResponse => ({
      root: {
        ...root,
        thread: { replyCount: 9, lastReplyAt: root.createdAt, recentReplierIds: [] },
      },
      replies,
      hasMore,
    });

    it.each([
      { load: loadThreadToEnd, name: 'the read to the end', hasMore: true },
      { load: catchUpThread, name: 'the catch-up', hasMore: false },
      { load: catchUpThread, name: 'the catch-up of the count', hasMore: true },
    ])('$name leaves the next account alone', async ({ load, hasMore }) => {
      startTestSession();
      const queryClient = cached([{ replies: [reply(1)], hasMore }]);
      const late = Promise.withResolvers<GetThreadResponse>();
      vi.mocked(threadsList)
        .mockReturnValueOnce(late.promise)
        .mockRejectedValue(new Error('asked for the next account'));
      const loading = load(queryClient, CHANNEL, ROOT);
      await vi.waitFor(() => {
        expect(threadsList).toHaveBeenCalledTimes(1);
      });

      sessionStore.setState({ accessToken: undefined });
      queryClient.clear();
      const next = data([{ replies: [reply(1)], hasMore }]);
      queryClient.setQueryData(threadQueryKey(CHANNEL, ROOT), next);
      late.resolve(page([reply(2)], true));
      await loading;

      expect(read(queryClient)).toBe(next);
      expect(threadsList).toHaveBeenCalledTimes(1);
    });
  });
});
