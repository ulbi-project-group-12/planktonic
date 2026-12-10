import type { QueryClient } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GetThreadResponse, ThreadReplyResponse } from '@app/contracts';
import { createQueryClient, threadsList } from '@/shared/api';
import {
  applyReply,
  closeThread,
  loadThreadToEnd,
  openThread,
  selectThread,
  type ThreadData,
  threadDraftKey,
  threadQueryKey,
  useOpenThread,
} from './thread';

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return { ...original, threadsList: vi.fn() };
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

  it('does not append past unloaded pages, and creates no cache for a closed thread', () => {
    const queryClient = cached([{ replies: [reply(1)], hasMore: true }]);

    applyReply(queryClient, CHANNEL, reply(5));
    expect(read(queryClient)?.pages[0]?.replies).toHaveLength(1);

    const empty = createQueryClient();
    applyReply(empty, CHANNEL, reply(1));
    expect(empty.getQueryData(threadQueryKey(CHANNEL, ROOT))).toBeUndefined();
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
});
