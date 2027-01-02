import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { aroundSplit, isStaleCopy, type MessageResponse } from '@app/contracts';
import {
  createQueryClient,
  getChannelListDirectMessagesQueryKey,
  getChannelListQueryKey,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi } from '@/shared/lib/testing';
import { noteMessageChange, READ_CHANGES_LIMIT } from './message-copies';
import { updateMessageReactions } from './reactions';
import {
  firstUnreadTarget,
  newerWindowCursor,
  olderWindowCursor,
  patchUnreadWindows,
  UNREAD_WINDOW_LIMIT,
  unreadWindowKey,
  type UnreadWindowQuery,
  useUnreadWindow,
  useUnreadWindowTarget,
} from './unread-window';

const CHANNEL = '00000000-0000-7000-8000-0000000000a1';
const AUTHOR = '00000000-0000-7000-8000-0000000000a2';
const ME = '00000000-0000-7000-8000-0000000000a3';
const SLUG = 'unread-window-test';
const CHIP = { emoji: '👍', count: 1, mine: false };

function msg(seq: number, overrides: Partial<MessageResponse> = {}): MessageResponse {
  const n = String(seq).padStart(12, '0');
  return {
    id: `10000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId: CHANNEL,
    authorId: AUTHOR,
    clientMsgId: `20000000-0000-7000-8000-${n}`,
    body: `message ${String(seq)}`,
    createdAt: '2026-12-10T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    ...overrides,
  };
}

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => msg(from + index));

afterEach(() => {
  server.resetHandlers();
});

describe('firstUnreadTarget', () => {
  it('opens after the read pointer when the first foreign unread is not in the loaded page', () => {
    // One foreign unread at 41 followed by any number of own messages still opens the window:
    // the count is not a seq distance and cannot decide the page (UL-787).
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 1 }, range(45, 94), ME)).toBe('41');
    expect(firstUnreadTarget({ lastReadSeq: '0', unreadCount: 300 }, range(20, 69), ME)).toBe('1');
  });

  it('keeps the live feed when its contiguous rows contain the first foreign unread', () => {
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 51 }, range(41, 90), ME)).toBeNull();
    const withOwnRows = [msg(40), msg(41, { authorId: ME }), msg(42, { authorId: ME }), msg(43)];
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 1 }, withOwnRows, ME)).toBeNull();
  });

  it('opens the window when the loaded history holds the first unread far above its end', () => {
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 51 }, range(1, 91), ME)).toBe('41');
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 50 }, range(1, 90), ME)).toBeNull();
  });

  it('reads duplicate live/window copies of one position once, conservatively as foreign', () => {
    const duplicateCopies = [msg(41, { authorId: ME }), msg(41), msg(42, { authorId: ME })];
    expect(
      firstUnreadTarget({ lastReadSeq: '40', unreadCount: 1 }, duplicateCopies, ME),
    ).toBeNull();
  });

  it('does not trust a loaded foreign row when an unloaded gap may hide an earlier one', () => {
    const withGap = [msg(40), msg(42), msg(43)];
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 2 }, withGap, ME)).toBe('41');
  });

  it('keeps the live feed when nothing is unread or nothing is known', () => {
    expect(firstUnreadTarget({ lastReadSeq: '40', unreadCount: 0 }, [], ME)).toBeNull();
    expect(firstUnreadTarget(undefined, [], ME)).toBeNull();
  });
});

describe('window cursors', () => {
  const page = (from: number, to: number, flags: { hasMore: boolean; hasMoreAfter?: boolean }) => ({
    messages: range(from, to),
    ...flags,
  });

  it('pages older from the around page and older pages while hasMore says so', () => {
    expect(olderWindowCursor(page(20, 29, { hasMore: true }), { aroundSeq: '25' })).toEqual({
      beforeSeq: '20',
    });
    expect(olderWindowCursor(page(1, 9, { hasMore: false }), { beforeSeq: '10' })).toBeUndefined();
  });

  it('an after page on top means older pages were dropped: older ones exist', () => {
    expect(olderWindowCursor(page(50, 59, { hasMore: true }), { afterSeq: '49' })).toEqual({
      beforeSeq: '50',
    });
  });

  it('pages newer from the around page by hasMoreAfter, and from after pages by hasMore', () => {
    expect(
      newerWindowCursor(page(20, 29, { hasMore: true, hasMoreAfter: true }), { aroundSeq: '25' }),
    ).toEqual({ afterSeq: '29' });
    expect(
      newerWindowCursor(page(20, 29, { hasMore: true, hasMoreAfter: false }), { aroundSeq: '25' }),
    ).toBeUndefined();
    expect(newerWindowCursor(page(30, 39, { hasMore: true }), { afterSeq: '29' })).toEqual({
      afterSeq: '39',
    });
    expect(newerWindowCursor(page(30, 33, { hasMore: false }), { afterSeq: '29' })).toBeUndefined();
  });

  it('a before page at the bottom means newer pages were dropped: newer ones exist', () => {
    expect(newerWindowCursor(page(10, 19, { hasMore: true }), { beforeSeq: '20' })).toEqual({
      afterSeq: '19',
    });
  });

  it('an empty page has nowhere to go', () => {
    expect(olderWindowCursor({ messages: [], hasMore: true }, { aroundSeq: '5' })).toBeUndefined();
    expect(
      newerWindowCursor({ messages: [], hasMore: false, hasMoreAfter: true }, { aroundSeq: '5' }),
    ).toBeUndefined();
  });
});

/** A channel of `total` messages served the way the API pages it. */
function serveChannel(total: number) {
  const requests: Record<string, string>[] = [];
  server.use(
    http.get('*/api/channels/:channelId/messages', ({ request }) => {
      const query = Object.fromEntries(new URL(request.url).searchParams);
      requests.push(query);
      const limit = Number(query.limit);
      if (query.aroundSeq) {
        const seq = Number(query.aroundSeq);
        const { before, after } = aroundSplit(limit);
        return HttpResponse.json({
          messages: range(Math.max(1, seq - before), Math.min(total, seq + after - 1)),
          hasMore: seq - before > 1,
          hasMoreAfter: seq + after - 1 < total,
        });
      }
      if (query.beforeSeq) {
        const end = Number(query.beforeSeq) - 1;
        return HttpResponse.json({
          messages: range(Math.max(1, end - limit + 1), end),
          hasMore: end - limit + 1 > 1,
        });
      }
      const start = Number(query.afterSeq) + 1;
      return HttpResponse.json({
        messages: range(start, Math.min(total, start + limit - 1)),
        hasMore: start + limit - 1 < total,
      });
    }),
  );
  return requests;
}

function WindowProbe({
  aroundSeq,
  observe,
}: {
  aroundSeq: string | null;
  observe: (feed: UnreadWindowQuery) => void;
}) {
  observe(useUnreadWindow(CHANNEL, aroundSeq));
  return null;
}

describe('useUnreadWindow', () => {
  it('loads nothing while there is no target', () => {
    const requests = serveChannel(10);
    let feed: UnreadWindowQuery | undefined;
    renderWithApi(<WindowProbe aroundSeq={null} observe={(next) => (feed = next)} />);

    expect(feed?.data).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('opens around the seq and pages both ways with the plain cursors', async () => {
    const requests = serveChannel(500);
    let feed: UnreadWindowQuery | undefined;
    renderWithApi(<WindowProbe aroundSeq="200" observe={(next) => (feed = next)} />);

    await waitFor(() => {
      expect(feed?.data?.messages).toHaveLength(UNREAD_WINDOW_LIMIT);
    });
    expect(requests[0]).toEqual({ aroundSeq: '200', limit: String(UNREAD_WINDOW_LIMIT) });
    expect(feed?.data?.messages[0]?.seq).toBe('175');
    expect(feed?.hasPreviousPage).toBe(true);
    expect(feed?.hasNextPage).toBe(true);

    await act(async () => {
      await feed?.fetchPreviousPage();
    });
    await act(async () => {
      await feed?.fetchNextPage();
    });

    expect(requests.slice(1)).toEqual([
      { beforeSeq: '175', limit: String(UNREAD_WINDOW_LIMIT) },
      { afterSeq: '224', limit: String(UNREAD_WINDOW_LIMIT) },
    ]);
    // The newer page's render may land after the fetch promise settles.
    await waitFor(() => {
      const seqs = feed?.data?.messages.map((message) => Number(message.seq)) ?? [];
      expect(seqs[0]).toBe(125);
      expect(seqs.at(-1)).toBe(274);
      // Contiguous: no hole and no duplicate between the pages.
      expect(seqs.every((seq, index) => index === 0 || seq === (seqs[index - 1] ?? 0) + 1)).toBe(
        true,
      );
    });
  });

  it('says it reached the newest message once the last page has nothing after it', async () => {
    serveChannel(210);
    let feed: UnreadWindowQuery | undefined;
    renderWithApi(<WindowProbe aroundSeq="200" observe={(next) => (feed = next)} />);

    await waitFor(() => {
      expect(feed?.data?.messages.at(-1)?.seq).toBe('210');
    });
    expect(feed?.hasNextPage).toBe(false);
  });
});

describe('useUnreadWindow: a message that changes while a page is on its way', () => {
  async function open() {
    serveChannel(100);
    const queryClient = createQueryClient({ retry: false });
    let feed: UnreadWindowQuery | undefined;
    renderWithApi(<WindowProbe aroundSeq="50" observe={(next) => (feed = next)} />, {
      queryClient,
    });
    await waitFor(() => {
      expect(feed?.data?.messages).toHaveLength(UNREAD_WINDOW_LIMIT);
    });
    const rowOf = (seq: number) => feed?.data?.messages.find((row) => row.seq === String(seq));
    return { queryClient, rowOf, load: () => feed!.fetchNextPage() };
  }

  it('keeps its newest copy, loaded already or brought by that page', async () => {
    const { queryClient, rowOf, load } = await open();
    const held = holdAnswer(() => HttpResponse.json({ messages: range(75, 100), hasMore: false }));
    server.use(http.get('*/api/channels/:channelId/messages', held.handler));
    const loading = load();
    await held.asked;
    const edited = msg(60, { body: 'edited', version: 2 });
    const deleted = msg(80, { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' });
    act(() => {
      patchUnreadWindows(queryClient, CHANNEL, edited, isStaleCopy);
      patchUnreadWindows(queryClient, CHANNEL, deleted, isStaleCopy);
      // The version stays: only the cached row says that somebody has reacted.
      updateMessageReactions(queryClient, CHANNEL, msg(61).id, () => [CHIP]);
    });
    held.answer();
    await act(() => loading);

    await waitFor(() => {
      expect(rowOf(80)).toEqual(deleted);
    });
    expect(rowOf(60)).toEqual(edited);
    expect(rowOf(61)?.reactions).toEqual([CHIP]);
    expect(rowOf(100)).toEqual(msg(100));
  });

  it.each([
    { what: 'replies in threads', fields: { parentId: msg(1).id }, isRefused: false },
    { what: 'messages', fields: {}, isRefused: true },
  ])(
    'does not show an old copy when more $what change than it remembers',
    async ({ fields, isRefused }) => {
      const { queryClient, rowOf, load } = await open();
      const held = holdAnswer(() =>
        HttpResponse.json({ messages: range(75, 100), hasMore: false }),
      );
      server.use(http.get('*/api/channels/:channelId/messages', held.handler));
      const loading = load();
      await held.asked;
      const deleted = msg(80, { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' });
      patchUnreadWindows(queryClient, CHANNEL, deleted, isStaleCopy);
      for (let n = 0; n < READ_CHANGES_LIMIT; n += 1) {
        noteMessageChange(queryClient, CHANNEL, { ...msg(1000 + n), ...fields });
      }
      // What is read after this page fails: nothing but the page itself can be on screen.
      server.use(
        http.get(
          '*/api/channels/:channelId/messages',
          () => new HttpResponse(null, { status: 500 }),
        ),
      );
      held.answer();
      await act(() => loading);

      await waitFor(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(rowOf(80)).toEqual(isRefused ? undefined : deleted);
      expect(rowOf(74)).toEqual(msg(74));
    },
  );

  it('lets a reaction go that a re-read no longer has', async () => {
    const { queryClient, rowOf } = await open();
    act(() => {
      updateMessageReactions(queryClient, CHANNEL, msg(61).id, () => [CHIP]);
    });
    await waitFor(() => {
      expect(rowOf(61)?.reactions).toEqual([CHIP]);
    });

    await act(() => queryClient.refetchQueries({ queryKey: unreadWindowKey(CHANNEL, '50') }));

    await waitFor(() => {
      expect(rowOf(61)).toEqual(msg(61));
    });
  });
});

describe('patchUnreadWindows', () => {
  it('replaces an edited message in every window of its channel and keeps its task plaques', () => {
    const queryClient = createQueryClient({ retry: false });
    const task = { key: 'WEB-1', projectKey: 'WEB', title: 'Fix', status: 'TODO' as const };
    queryClient.setQueryData(unreadWindowKey(CHANNEL, '5'), {
      pages: [
        { messages: [msg(4), msg(5, { tasks: [task] })], hasMore: false, hasMoreAfter: false },
      ],
      pageParams: [{ aroundSeq: '5' }],
    });

    patchUnreadWindows(
      queryClient,
      CHANNEL.toUpperCase(),
      msg(5, { body: 'edited', version: 2 }),
      isStaleCopy,
    );

    const data = queryClient.getQueryData<{ pages: { messages: MessageResponse[] }[] }>(
      unreadWindowKey(CHANNEL, '5'),
    );
    expect(data?.pages[0]?.messages[1]).toMatchObject({
      body: 'edited',
      version: 2,
      tasks: [task],
    });
    expect(data?.pages[0]?.messages[0]).toEqual(msg(4));
  });

  it('keeps a newer cached copy over a stale one', () => {
    const queryClient = createQueryClient({ retry: false });
    const tombstone = msg(5, { deletedAt: '2026-12-10T11:00:00.000Z', body: '', version: 3 });
    queryClient.setQueryData(unreadWindowKey(CHANNEL, '5'), {
      pages: [{ messages: [tombstone], hasMore: false, hasMoreAfter: false }],
      pageParams: [{ aroundSeq: '5' }],
    });

    patchUnreadWindows(
      queryClient,
      CHANNEL,
      msg(5, { body: 'late edit', version: 2 }),
      isStaleCopy,
    );

    const data = queryClient.getQueryData<{ pages: { messages: MessageResponse[] }[] }>(
      unreadWindowKey(CHANNEL, '5'),
    );
    expect(data?.pages[0]?.messages[0]).toEqual(tombstone);
  });
});

describe('useUnreadWindowTarget', () => {
  function TargetProbe({
    channelId,
    projectKey = null,
    jumpTo = null,
    authorshipLoading = false,
    live = [],
    failed = false,
    refreshing = false,
    viewingHistory = false,
    observe,
  }: {
    channelId: string;
    projectKey?: string | null;
    jumpTo?: string | null;
    authorshipLoading?: boolean;
    live?: readonly MessageResponse[];
    failed?: boolean;
    refreshing?: boolean;
    viewingHistory?: boolean;
    observe: (target: ReturnType<typeof useUnreadWindowTarget>) => void;
  }) {
    observe(
      useUnreadWindowTarget(
        SLUG,
        channelId,
        { projectKey, isConversation: projectKey === null },
        { messages: live, settled: true, failed, refreshing, viewingHistory },
        authorshipLoading ? undefined : ME,
        jumpTo,
      ),
    );
    return null;
  }

  it('waits for the channel list before deciding, so a reload still opens on the unread', async () => {
    let answer: (() => void) | undefined;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/WEB/channels`, async () => {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return HttpResponse.json([
          {
            id: CHANNEL,
            name: 'general',
            description: '',
            type: 'PUBLIC',
            archivedAt: null,
            lastReadSeq: '100',
            unreadCount: 120,
            mentionCount: 0,
          },
        ]);
      }),
    );
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    renderWithApi(
      <TargetProbe channelId={CHANNEL} projectKey="WEB" observe={(next) => (target = next)} />,
    );
    expect(target).toMatchObject({ pending: true, aroundSeq: null });

    await waitFor(() => {
      expect(answer).toBeDefined();
    });
    act(() => {
      answer?.();
    });
    await waitFor(() => {
      expect(target).toMatchObject({ pending: false, aroundSeq: '101' });
    });
  });

  it('does not go back to loading when the list leaves the cache later (UL-1115)', async () => {
    const list = getChannelListQueryKey(SLUG, 'WEB');
    let reads = 0;
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/WEB/channels`, () => {
        reads += 1;
        return HttpResponse.json([]);
      }),
    );
    const seen: boolean[] = [];
    const { queryClient } = renderWithApi(
      <TargetProbe
        channelId={CHANNEL}
        projectKey="WEB"
        observe={({ pending }) => {
          seen.push(pending);
        }}
      />,
    );
    await waitFor(() => {
      expect(seen.at(-1)).toBe(false);
    });
    seen.length = 0;
    await act(async () => {
      queryClient
        .getQueryCache()
        .find({ queryKey: list })
        ?.setState({ data: undefined, status: 'pending' });
      // React Query tells its observers in the next macrotask.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reads).toBe(1);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
  });

  it('decides "no window" when the list fails', async () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/WEB/channels`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    renderWithApi(
      <TargetProbe channelId={CHANNEL} projectKey="WEB" observe={(next) => (target = next)} />,
    );
    await waitFor(() => {
      expect(target).toMatchObject({ pending: false, aroundSeq: null });
    });
  });

  it('waits for authorship before deciding whether the first unread is in the live page', async () => {
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/WEB/channels`, () =>
        HttpResponse.json([
          {
            id: CHANNEL,
            name: 'general',
            description: '',
            type: 'PUBLIC',
            archivedAt: null,
            lastReadSeq: '100',
            unreadCount: 1,
            mentionCount: 0,
          },
        ]),
      ),
    );
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    const { rerender } = renderWithApi(
      <TargetProbe
        channelId={CHANNEL}
        projectKey="WEB"
        authorshipLoading
        observe={(next) => (target = next)}
      />,
    );
    await waitFor(() => {
      expect(target?.unread?.unreadCount).toBe(1);
    });
    expect(target).toMatchObject({ pending: true, aroundSeq: null });

    rerender(
      <TargetProbe channelId={CHANNEL} projectKey="WEB" observe={(next) => (target = next)} />,
    );
    expect(target).toMatchObject({ pending: false, aroundSeq: '101' });
  });

  it('decides once when the channel opens, and leave returns to the live feed', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
      {
        channelId: CHANNEL,
        peer: { userId: AUTHOR, name: 'Boris', active: true },
        lastReadSeq: '100',
        unreadCount: 120,
        mentionCount: 0,
      },
    ]);
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    const { rerender } = renderWithApi(
      <TargetProbe channelId={CHANNEL} observe={(next) => (target = next)} />,
      { queryClient },
    );
    expect(target?.aroundSeq).toBe('101');

    // The open channel was marked read: the decision made on opening stays.
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
      {
        channelId: CHANNEL,
        peer: { userId: AUTHOR, name: 'Boris', active: true },
        lastReadSeq: '220',
        unreadCount: 0,
        mentionCount: 0,
      },
    ]);
    rerender(<TargetProbe channelId={CHANNEL} observe={(next) => (target = next)} />);
    expect(target?.aroundSeq).toBe('101');

    act(() => {
      target?.leave();
    });
    expect(target?.aroundSeq).toBeNull();
  });

  it('opens at the first unread again on demand, even when the target seq is unchanged', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
      {
        channelId: CHANNEL,
        peer: { userId: AUTHOR, name: 'Boris', active: true },
        lastReadSeq: '100',
        unreadCount: 1,
        mentionCount: 0,
      },
    ]);
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    renderWithApi(<TargetProbe channelId={CHANNEL} observe={(next) => (target = next)} />, {
      queryClient,
    });
    expect(target?.aroundSeq).toBe('101');
    const revision = target?.revision;

    act(() => {
      target?.open('101');
    });
    expect(target).toMatchObject({ aroundSeq: '101', revision: (revision ?? 0) + 1 });
  });

  it('waits for a cached live page that ends before the first unread message', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
      {
        channelId: CHANNEL,
        peer: { userId: AUTHOR, name: 'Boris', active: true },
        lastReadSeq: '100',
        unreadCount: 3,
        mentionCount: 0,
      },
    ]);
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    const observe = (next: typeof target) => (target = next);
    const { rerender } = renderWithApi(
      <TargetProbe channelId={CHANNEL} live={range(51, 100)} observe={observe} />,
      { queryClient },
    );
    expect(target).toMatchObject({ pending: true, aroundSeq: null });

    // The three new messages arrived: they are on the live page, no window is needed.
    rerender(<TargetProbe channelId={CHANNEL} live={range(54, 103)} observe={observe} />);
    expect(target).toMatchObject({ pending: false, aroundSeq: null });
  });

  describe('a cached page that holds the first unread message (UL-808)', () => {
    function openCached(unreadCount: number, probe: Partial<Parameters<typeof TargetProbe>[0]>) {
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
        {
          channelId: CHANNEL,
          peer: { userId: AUTHOR, name: 'Boris', active: true },
          lastReadSeq: '55',
          unreadCount,
          mentionCount: 0,
        },
      ]);
      let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
      const element = (props: Partial<Parameters<typeof TargetProbe>[0]>) => (
        <TargetProbe channelId={CHANNEL} {...props} observe={(next) => (target = next)} />
      );
      const { rerender } = renderWithApi(element(probe), { queryClient });
      return {
        target: () => target,
        /** The reader's mark is stored. */
        read: (lastReadSeq: number, left: number) => {
          queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
            {
              channelId: CHANNEL,
              peer: { userId: AUTHOR, name: 'Boris', active: true },
              lastReadSeq: String(lastReadSeq),
              unreadCount: left,
              mentionCount: 0,
            },
          ]);
        },
        show: (props: Partial<Parameters<typeof TargetProbe>[0]>) => {
          rerender(element(props));
        },
      };
    }
    const cached = range(11, 60);

    it('waits for the refresh, then opens on the first unread message', () => {
      const feed = openCached(105, { live: cached });
      expect(feed.target()).toMatchObject({ pending: true, aroundSeq: null });
      feed.show({ live: cached, refreshing: true });
      expect(feed.target()).toMatchObject({ pending: true });
      // A live message does not fill the gap.
      feed.show({ live: [...cached, msg(160)], refreshing: true });
      expect(feed.target()).toMatchObject({ pending: true });
      feed.show({ live: range(111, 160), refreshing: false });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: '56' });
    });

    it('stays in the live feed when the refreshed page still holds it', () => {
      const feed = openCached(20, { live: cached, refreshing: true });
      expect(feed.target()).toMatchObject({ pending: true });
      feed.show({ live: range(26, 75), refreshing: true });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
    });

    it('does not wait when the page holds every unread message', () => {
      expect(openCached(5, { live: cached }).target()).toMatchObject({
        pending: false,
        aroundSeq: null,
      });
    });

    it('does not wait for pull request messages it holds, signed by the reader (UL-1044)', () => {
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
      const live = [...range(11, 59), msg(60, { authorId: ME, pullRequest })];
      expect(openCached(5, { live }).target()).toMatchObject({ pending: false, aroundSeq: null });
    });

    it('does not wait for ever for a count that is too high', () => {
      const feed = openCached(9, { live: cached, refreshing: true });
      expect(feed.target()).toMatchObject({ pending: true });
      feed.show({ live: cached, refreshing: false });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
    });

    it('does not wait after the refresh failed', () => {
      const feed = openCached(105, { live: cached, refreshing: true });
      feed.show({ live: cached, refreshing: true, failed: true });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
    });

    it('opens where the reader has got to once a refresh after the failed one succeeds', () => {
      const feed = openCached(105, { live: cached, refreshing: true });
      feed.show({ live: cached, failed: true });
      // The cached rows can be read meanwhile, also during the next attempt.
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
      feed.show({ live: cached, failed: true, refreshing: true });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
      feed.read(58, 102);
      feed.show({ live: range(111, 160) });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: '59' });
    });

    it('stays readable after the failure when an edit is written into the cache', () => {
      const feed = openCached(105, { live: cached, refreshing: true });
      feed.show({ live: cached, failed: true });
      // The cache calls itself loaded now, but no refresh has succeeded.
      const edited = [msg(11, { body: 'edited', version: 2 }), ...range(12, 60)];
      feed.show({ live: edited });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
      feed.show({ live: edited, refreshing: true });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
      feed.show({ live: range(111, 160) });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: '56' });
    });

    it('does not let a live message after a gap be read before the gap', () => {
      const feed = openCached(105, { live: cached, failed: true });
      expect(feed.target()).toMatchObject({ pending: false });
      feed.show({ live: [...cached, msg(160)] });
      expect(feed.target()).toMatchObject({ pending: true, aroundSeq: null });
      feed.show({ live: range(11, 61) });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
    });

    it('a reader who left for the end after a failed refresh stays there', () => {
      const feed = openCached(105, { live: cached, failed: true });
      act(() => {
        feed.target()?.leave();
      });
      feed.show({ live: range(111, 160) });
      expect(feed.target()).toMatchObject({ pending: false, aroundSeq: null });
    });

    it.each(Array.from({ length: 30 }, (_, seed) => seed + 1))(
      'opens on the first unread message after any trouble of the refresh, seed %i',
      (seed) => {
        let state = seed;
        const random = () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
        const feed = openCached(105, { live: cached });
        let read = 55;
        let everFailed = false;
        for (let step = 0; step < 15; step += 1) {
          const failed = random() < 0.5;
          // A paused request is still to be finished: the feed passes it as a running one. Without
          // an error, a refresh stops running only with its answer.
          feed.show({ live: cached, failed, refreshing: !failed || random() < 0.5 });
          everFailed ||= failed;
          expect(feed.target()).toMatchObject({ pending: !everFailed, aroundSeq: null });
          if (everFailed && read < 59 && random() < 0.3) {
            read += 1;
            feed.read(read, 160 - read);
          }
        }
        feed.show({ live: range(111, 160) });
        expect(feed.target()).toMatchObject({ pending: false, aroundSeq: String(read + 1) });
      },
    );

    it('waits on a history page only while opening replaces it', () => {
      const history = { live: cached, viewingHistory: true };
      const reopened = openCached(105, history);
      expect(reopened.target()).toMatchObject({ pending: true });
      reopened.show({ live: range(111, 160) });
      expect(reopened.target()).toMatchObject({ pending: false, aroundSeq: '56' });

      const scrolledUp = openCached(105, { live: cached });
      scrolledUp.show(history);
      expect(scrolledUp.target()).toMatchObject({ pending: false });
    });
  });

  it('does not wait for a live page that no longer catches up', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
      {
        channelId: CHANNEL,
        peer: { userId: AUTHOR, name: 'Boris', active: true },
        lastReadSeq: '100',
        unreadCount: 3,
        mentionCount: 0,
      },
    ]);
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    renderWithApi(
      <TargetProbe
        channelId={CHANNEL}
        live={range(51, 100)}
        failed
        observe={(next) => (target = next)}
      />,
      { queryClient },
    );
    expect(target).toMatchObject({ pending: false, aroundSeq: '101' });
  });

  it('loads the window again when paging dropped the page it opened on', () => {
    const queryClient = createQueryClient({ retry: false });
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    renderWithApi(<TargetProbe channelId={CHANNEL} observe={(next) => (target = next)} />, {
      queryClient,
    });
    const key = unreadWindowKey(CHANNEL, '101');
    const cache = (messages: MessageResponse[]) => {
      queryClient.setQueryData(key, {
        pages: [{ messages, hasMore: true }],
        pageParams: [{ afterSeq: '1' }],
      });
    };
    cache(range(90, 139));
    act(() => {
      target?.open('101');
    });
    expect(queryClient.getQueryData(key)).toBeDefined();

    cache(range(200, 249));
    act(() => {
      target?.open('101');
    });
    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it('takes from the page of a link what its own rows have missed, a removed reaction too', () => {
    const queryClient = createQueryClient({ retry: false });
    let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
    renderWithApi(<TargetProbe channelId={CHANNEL} observe={(next) => (target = next)} />, {
      queryClient,
    });
    const key = unreadWindowKey(CHANNEL, '5');
    queryClient.setQueryData(key, {
      pages: [{ messages: [msg(4, { version: 3 }), msg(5, { reactions: [CHIP] })], hasMore: true }],
      pageParams: [{ aroundSeq: '5' }],
    });

    act(() => {
      target?.open('5', { messages: [msg(4), msg(5)], hasMore: true });
    });

    expect(queryClient.getQueryData(key)).toEqual({
      pages: [{ messages: [msg(4, { version: 3 }), msg(5)], hasMore: true }],
      pageParams: [{ aroundSeq: '5' }],
    });
  });

  describe('a jump to a message (UL-366)', () => {
    it('opens on it at once, over the unread position and without waiting for the lists', () => {
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(getChannelListDirectMessagesQueryKey(SLUG), [
        {
          channelId: CHANNEL,
          peer: { userId: AUTHOR, name: 'Boris', active: true },
          lastReadSeq: '100',
          unreadCount: 120,
        },
      ]);
      let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
      renderWithApi(
        <TargetProbe channelId={CHANNEL} jumpTo="7" observe={(next) => (target = next)} />,
        { queryClient },
      );
      expect(target).toMatchObject({ pending: false, aroundSeq: '7' });
    });

    it('opens a new window for another jump in the same channel, and leave keeps the live feed', () => {
      let target: ReturnType<typeof useUnreadWindowTarget> | undefined;
      const { rerender } = renderWithApi(
        <TargetProbe channelId={CHANNEL} jumpTo="7" observe={(next) => (target = next)} />,
      );
      expect(target?.aroundSeq).toBe('7');

      rerender(<TargetProbe channelId={CHANNEL} jumpTo="42" observe={(next) => (target = next)} />);
      expect(target?.aroundSeq).toBe('42');

      act(() => {
        target?.leave();
      });
      expect(target?.aroundSeq).toBeNull();
      // The same jump stays left: the feed does not snap back to it on the next render.
      rerender(<TargetProbe channelId={CHANNEL} jumpTo="42" observe={(next) => (target = next)} />);
      expect(target?.aroundSeq).toBeNull();
    });
  });
});
