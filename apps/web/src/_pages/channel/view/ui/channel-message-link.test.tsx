import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import type { Ref } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { applyMessageNewEvent, messagesQueryKey, returnToLatestMessages } from '../model/messages';
import { getNewMessagesStore } from '../model/new-messages';
import { ChannelMessages } from './channel-messages';

const ROW = 50;
const VIEWPORT = 300;

// jsdom has no layout, so the mocked list moves its element as the real one does in a browser: to
// the place it opens at only some frames after it was mounted, and to any other place at once.
vi.mock('react-virtuoso', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-virtuoso')>();
  const { createElement, useEffect, useImperativeHandle, useRef } = await import('react');
  interface Location {
    index: number | 'LAST';
    align?: string;
  }
  const moveTo = ({ index, align }: Location) => {
    const list = document.querySelector('[data-virtuoso-scroller]');
    if (!list) return;
    const end = list.scrollHeight - list.clientHeight;
    const row = index === 'LAST' ? end : index * ROW;
    const top = align === 'center' ? row - (list.clientHeight - ROW) / 2 : row;
    list.scrollTo({ top: Math.max(0, Math.min(end, top)) });
  };
  const Virtuoso = ({
    ref,
    ...props
  }: VirtuosoProps<unknown, unknown> & { ref?: Ref<VirtuosoHandle> }) => {
    const innerRef = useRef<VirtuosoHandle>(null);
    const measuredRef = useRef(props.totalListHeightChanged);
    measuredRef.current = props.totalListHeightChanged;
    const openingRef = useRef(props.initialTopMostItemIndex as Location);
    useEffect(() => {
      let frames = 0;
      let frame = 0;
      const open = () => {
        frames += 1;
        if (frames < 12) {
          frame = requestAnimationFrame(open);
          return;
        }
        measuredRef.current?.(40 * ROW);
        moveTo(openingRef.current);
        // The rows there are measured before the scroll event.
        measuredRef.current?.(40 * ROW);
      };
      frame = requestAnimationFrame(open);
      return () => {
        cancelAnimationFrame(frame);
      };
    }, []);
    useImperativeHandle(ref, () => {
      const handle = innerRef.current;
      if (!handle) throw new Error('the list has no handle');
      return {
        ...handle,
        scrollToIndex: (location) => {
          handle.scrollToIndex(location);
          moveTo(location as Location);
        },
      };
    });
    return createElement(original.Virtuoso, { ...props, ref: innerRef });
  };
  return { ...original, Virtuoso };
});

// jsdom has no scrollTo; like a browser's, it tells of a move with an event a little later.
(Element.prototype as { scrollTo?: (options: ScrollToOptions) => void }).scrollTo = function (
  this: Element,
  { top = 0 },
) {
  if (this.scrollTop === top) return;
  this.scrollTop = top;
  requestAnimationFrame(() => fireEvent.scroll(this));
};

// Nor scrollBy, the way the list corrects its own offset.
(Element.prototype as { scrollBy?: (options: ScrollToOptions) => void }).scrollBy = function (
  this: Element,
  { top = 0 },
) {
  this.scrollTop += top;
};

// The bar shows itself by the layout, which jsdom does not have. Here only its button matters.
vi.mock('./channel-unread-above', () => ({
  ChannelUnreadAbove: (props: { onGo: () => void; liveReachesEnd: boolean }) => (
    <button type="button" onClick={props.onGo} data-live={props.liveReachesEnd}>
      Go to first unread
    </button>
  ),
}));

const SLUG = 'message-link';
const KEY = 'WEB';
const API = 'http://api.example.invalid/api/workspaces';

const idOf = (seq: number) => `30000000-0000-7000-8000-${String(seq).padStart(12, '0')}`;

function message(seq: number, channelId: string) {
  return {
    id: idOf(seq),
    seq: String(seq),
    channelId,
    authorId: '019a8f00-0000-7000-8000-000000000099',
    clientMsgId: idOf(seq).replace('3', '4'),
    body: `foreign ${String(seq)}`,
    createdAt: new Date(1_700_000_000_000 + seq * 60_000).toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await response.json()) as T;
}

/**
 * A channel of `count` foreign messages, whose live page starts at `liveFrom`. `grow` adds messages
 * no live event tells of.
 */
async function serveChannel({
  count = 40,
  lastReadSeq = count,
  liveFrom = 1,
}: { count?: number; lastReadSeq?: number; liveFrom?: number } = {}) {
  const url = `${API}/${SLUG}/projects/${KEY}/channels`;
  const { id } = await post<{ id: string }>(url, { name: `link-${uuidv7()}` });
  const entry = ((await (await fetch(url)).json()) as { id: string }[]).find(
    (item) => item.id === id,
  );
  let from = liveFrom;
  const all = Array.from({ length: count }, (_, index) => message(index + 1, id));
  const asked = { around: [] as string[], before: [] as string[] };
  /** What the answers with the latest page and with an older one wait for. */
  const latest = { held: Promise.resolve(), status: 200 };
  /** The status the unread window is answered with. */
  const window = { status: 200 };
  const older = { held: Promise.resolve() };
  /** What the channel list, which tells how much is unread, waits for. */
  const list = { held: Promise.resolve() };
  server.use(
    http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, async () => {
      await list.held;
      return HttpResponse.json([
        {
          ...entry,
          lastReadSeq: String(lastReadSeq),
          unreadCount: all.length - lastReadSeq,
          mentionCount: 0,
        },
      ]);
    }),
    http.get(`*/api/channels/${id}/messages`, async ({ request }) => {
      const params = new URL(request.url).searchParams;
      const around = params.get('aroundSeq');
      const before = params.get('beforeSeq');
      const refuse = (status: number) =>
        HttpResponse.json({ statusCode: status, message: 'no' }, { status });
      if (around !== null) {
        asked.around.push(around);
        if (window.status !== 200) return refuse(window.status);
        return HttpResponse.json({
          messages: all.slice(0, 10),
          hasMore: false,
          hasMoreAfter: true,
        });
      }
      if (before !== null) asked.before.push(before);
      if (before !== null) {
        await older.held;
        return HttpResponse.json({ messages: all.slice(0, Number(before) - 1), hasMore: false });
      }
      const after = params.get('afterSeq');
      if (after !== null) {
        const rows = all.slice(Number(after));
        return HttpResponse.json({ messages: rows.slice(0, 50), hasMore: rows.length > 50 });
      }
      await latest.held;
      if (latest.status !== 200) return refuse(latest.status);
      return HttpResponse.json({ messages: all.slice(from - 1), hasMore: from > 1 });
    }),
  );
  const grow = (to: number, queryClient: QueryClient) => {
    // The visit was long ago: the feed is still cached and gets refreshed, the list is read anew.
    void queryClient.invalidateQueries({ queryKey: messagesQueryKey(id), refetchType: 'none' });
    queryClient.removeQueries({
      predicate: ({ queryKey }) => JSON.stringify(queryKey).includes('/projects/'),
    });
    while (all.length < to) all.push(message(all.length + 1, id));
    from = to - 49;
  };
  return { channelId: id, asked, latest, older, list, window, grow };
}

const subject = (channelId: string, target?: number, sendCount = 0) => (
  <VirtuosoMockContext value={{ viewportHeight: 5_000, itemHeight: ROW }}>
    <ChannelMessages
      workspaceSlug={SLUG}
      channelId={channelId}
      channelProjectKey={KEY}
      targetMessageId={target === undefined ? undefined : idOf(target)}
      sendCount={sendCount}
    />
  </VirtuosoMockContext>
);

const END = 40 * ROW - VIEWPORT;
/** The offset with row `index` in the middle. */
const middleOf = (index: number) => index * ROW - (VIEWPORT - ROW) / 2;

const feed = () => screen.getByRole('log', { name: 'Channel messages' });
const highlighted = () => document.querySelector('article.bg-brand-subtle')?.textContent ?? null;

/** Waits until the feed has opened and stays at `top`. */
async function expectAt(top: number) {
  await waitFor(() => {
    expect(feed().scrollTop).toBe(top);
  });
  // Longer than the list takes to open in: nothing moves it afterwards.
  await act(async () => {
    for (let frame = 0; frame < 20; frame += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
  expect(feed().scrollTop).toBe(top);
}

describe('a link to a message of the channel (UL-859)', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await post(API, { name: 'Message Link', slug: SLUG });
    await post(`${API}/${SLUG}/projects`, { name: 'Web Project', key: KEY });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(40 * ROW);
    // Rows of one height, one under the other.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const list = this.closest<HTMLElement>('[data-virtuoso-scroller]');
      if (!list) return new DOMRect();
      if (list === this) return new DOMRect(0, 0, 0, VIEWPORT);
      const rows = [...list.querySelectorAll('[data-message-seq]')];
      return new DOMRect(0, rows.indexOf(this) * ROW - list.scrollTop, 0, ROW);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const open = (
    channelId: string,
    target?: number,
    queryClient = createQueryClient({ retry: false }),
  ) => {
    const view = renderWithApi(subject(channelId, target), { queryClient });
    return {
      queryClient,
      leave: view.unmount,
      go: (to?: number, sendCount?: number) => {
        view.rerender(subject(channelId, to, sendCount));
      },
      reset: () => {
        act(() => {
          returnToLatestMessages(view.queryClient, channelId);
        });
      },
      arrive: (seq = 41) => {
        act(() => {
          const arrived = message(seq, channelId);
          applyMessageNewEvent(view.queryClient, channelId, { message: arrived }, 'someone-else');
        });
      },
    };
  };

  it('opens the channel on the message, and a new one does not take the reader away', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(middleOf(14));
    expect(highlighted()).toContain('foreign 15');

    view.arrive();
    expect(await screen.findByRole('button', { name: /new message/ })).toBeInTheDocument();
    expect(feed().scrollTop).toBe(middleOf(14));
  });

  it('opens on the message instead of the window at the first unread one', async () => {
    const { channelId } = await serveChannel({ lastReadSeq: 2, liveFrom: 11 });
    open(channelId, 25);
    await screen.findByText('foreign 25');
    // The live page starts at message 11.
    await expectAt(middleOf(14));
    expect(highlighted()).toContain('foreign 25');
  });

  it('stays on the message when the feed looked shorter while it was opening', async () => {
    const { channelId } = await serveChannel();
    open(channelId, 15);
    await screen.findByText('foreign 15');
    // By the estimated heights of its rows the list ends where it stands.
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get');
    height.mockReturnValue(VIEWPORT);
    fireEvent.scroll(feed());
    height.mockReturnValue(40 * ROW);
    await expectAt(middleOf(14));
  });

  it('follows new messages when the link names the newest one', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 40);
    await screen.findByText('foreign 40');
    await expectAt(END);
    expect(highlighted()).toContain('foreign 40');

    view.arrive();
    await screen.findByText('foreign 41');
    expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
  });

  it('loads older messages when the link names the oldest loaded one', async () => {
    const { channelId, asked } = await serveChannel({ liveFrom: 11 });
    open(channelId, 11);
    await screen.findByText('foreign 11');
    // The feed stands at its top from the start: no scroll asks for them.
    await waitFor(() => {
      expect(asked.before).toEqual(['11']);
    });
    expect(highlighted()).toContain('foreign 11');
  });

  it('asks for the older messages again when a refresh took the place of the request', async () => {
    const { channelId, asked, older } = await serveChannel({ liveFrom: 11 });
    older.held = new Promise(() => {});
    const view = open(channelId, 11);
    await waitFor(() => {
      expect(asked.before).toEqual(['11']);
    });
    older.held = Promise.resolve();
    // A connect of the socket reads the latest page again.
    act(() => {
      void view.queryClient.invalidateQueries({ queryKey: messagesQueryKey(channelId) });
    });
    expect(await screen.findByText('foreign 1')).toBeInTheDocument();
    expect(asked.before).toEqual(['11', '11']);
  });

  it('stays at the newest messages when the message is not loaded', async () => {
    const { channelId, asked } = await serveChannel({ liveFrom: 11 });
    open(channelId, 5);
    await screen.findByText('foreign 40');
    await expectAt(END);
    expect(highlighted()).toBeNull();
    expect(asked.around).toEqual([]);
  });

  it('goes to the message of each link pressed in the open channel, also to one again', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId);
    await screen.findByText('foreign 40');
    await expectAt(END);
    for (const target of [10, 25, 10]) {
      view.go(target);
      await expectAt(middleOf(target - 1));
      expect(highlighted()).toContain(`foreign ${String(target)}`);
    }

    // Back to the channel's own address and forward to the link.
    view.go();
    expect(highlighted()).toBeNull();
    feed().scrollTo({ top: END });
    await expectAt(END);
    view.go(10);
    await expectAt(middleOf(9));
  });

  it('goes to a link pressed while the channel is still opening', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId);
    await screen.findByText('foreign 40');
    view.go(15);
    await expectAt(middleOf(14));
  });

  it('tells of the first message that comes after such a link', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId);
    await screen.findByText('foreign 40');
    view.go(15);
    await expectAt(middleOf(14));
    view.arrive();
    expect(await screen.findByRole('button', { name: /1 new message/ })).toBeInTheDocument();
    expect(feed().scrollTop).toBe(middleOf(14));
  });

  it('goes to such a link also when the machine is slow to open the channel', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId);
    await screen.findByText('foreign 40');
    expect(feed().scrollTop).toBe(0);
    // Much time passes before the frames in which the list makes its first scroll.
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + 5_000);
    view.go(15);
    await expectAt(middleOf(14));
  });

  it('goes to a message that came while the reader was away', async () => {
    const { channelId, grow, latest } = await serveChannel();
    const first = open(channelId);
    await screen.findByText('foreign 40');
    await expectAt(END);
    first.leave();
    grow(50, first.queryClient);
    let answer = () => {};
    latest.held = new Promise((resolve) => {
      answer = resolve;
    });

    // The rows of the visit before are shown at their end until the answer brings the message.
    open(channelId, 45, first.queryClient);
    await screen.findByText('foreign 40');
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(50 * ROW);
    answer();
    await screen.findByText('foreign 45');
    await expectAt(middleOf(44));
    expect(highlighted()).toContain('foreign 45');
    expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
  });

  it('goes to the end for an own message', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(middleOf(14));
    view.go(15, 1);
    await expectAt(END);
  });
  it('leaves the unread window for a link, and goes to the end from there on', async () => {
    const { channelId, asked } = await serveChannel({ lastReadSeq: 2, liveFrom: 11 });
    const view = open(channelId);
    await screen.findByText('foreign 3');
    expect(asked.around).toEqual(['3']);
    view.go(25);
    await screen.findByText('foreign 25');
    await expectAt(middleOf(14));
    view.arrive();
    expect(await screen.findByRole('button', { name: /new message/ })).toBeInTheDocument();
    expect(feed().scrollTop).toBe(middleOf(14));

    // Back in the window, an own message leads to the end and not to the link's message again.
    fireEvent.click(screen.getByRole('button', { name: 'Go to first unread' }));
    await screen.findByText('foreign 3');
    view.go(25, 1);
    await screen.findByText('foreign 40');
    await expectAt(END);
  });

  it('opens at the end when the feed is reset to its latest page', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(middleOf(14));
    view.reset();
    await waitFor(() => {
      expect(screen.queryByText('foreign 15')).not.toBeInTheDocument();
    });
    await screen.findByText('foreign 15');
    await expectAt(END);
  });

  it('keeps the oldest message of a full page when a new one comes while it opens', async () => {
    const { channelId } = await serveChannel({ count: 50 });
    const view = open(channelId, 1);
    await screen.findByText('foreign 1');
    // The feed stands at its top from the start: no scroll event says it is not at its end.
    view.arrive(51);
    expect(await screen.findByRole('button', { name: /new message/ })).toBeInTheDocument();
    expect(highlighted()).toContain('foreign 1');
    expect(feed().scrollTop).toBe(0);
  });

  it('follows a new message at once after a link, the unread window and a reset', async () => {
    const { channelId, latest } = await serveChannel({ lastReadSeq: 2, liveFrom: 11 });
    const view = open(channelId, 25);
    await screen.findByText('foreign 25');
    await expectAt(middleOf(14));
    fireEvent.click(screen.getByRole('button', { name: 'Go to first unread' }));
    await screen.findByText('foreign 3');
    // The latest page is read again under the window.
    let answer = () => {};
    latest.held = new Promise((resolve) => {
      answer = resolve;
    });
    view.reset();
    const bar = screen.getByRole('button', { name: 'Go to first unread' });
    await waitFor(() => {
      expect(bar).toHaveAttribute('data-live', 'false');
    });
    answer();
    await waitFor(() => {
      expect(bar).toHaveAttribute('data-live', 'true');
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Back to latest messages' }));
    await screen.findByText('foreign 40');
    // Before the list has made its first scroll.
    view.arrive();
    await screen.findByText('foreign 41');
    expect(getNewMessagesStore(view.queryClient, channelId).getState().count).toBe(0);
  });

  it('keeps a message known from an earlier visit when a page of new ones came since', async () => {
    const { channelId, grow } = await serveChannel({ count: 50 });
    const visit = open(channelId);
    await screen.findByText('foreign 50');
    visit.leave();
    grow(140, visit.queryClient);

    open(channelId, 10, visit.queryClient);
    await screen.findByText('foreign 10');
    expect(await screen.findByRole('button', { name: /new messages/ })).toBeInTheDocument();
    await expectAt(middleOf(9));
    expect(highlighted()).toContain('foreign 10');
  });

  it('opens at the first unread message when the refresh drops the message of the link', async () => {
    const { channelId, asked, grow } = await serveChannel({ count: 50 });
    const visit = open(channelId);
    await screen.findByText('foreign 50');
    visit.leave();
    grow(140, visit.queryClient);

    // At the end of the cached page the feed goes on to the newest messages.
    open(channelId, 50, visit.queryClient);
    await waitFor(() => {
      expect(asked.around).toEqual(['51']);
    });
    await waitFor(() => {
      expect(highlighted()).toBeNull();
    });
  });
  it('follows a message that comes as soon as the feed has let go of a dropped one', async () => {
    const { channelId, list, grow } = await serveChannel({ count: 50 });
    const visit = open(channelId);
    await screen.findByText('foreign 50');
    visit.leave();
    grow(50, visit.queryClient);
    let answer = () => {};
    list.held = new Promise((resolve) => {
      answer = resolve;
    });

    const view = open(channelId, 10, visit.queryClient);
    await screen.findByText('foreign 10');
    await expectAt(middleOf(9));
    // The message leaves the feed before it is known that nothing is unread.
    act(() => {
      view.queryClient.setQueryData(messagesQueryKey(channelId), {
        pages: [
          {
            messages: Array.from({ length: 30 }, (_, index) => message(index + 21, channelId)),
            hasMore: true,
          },
        ],
        pageParams: [null],
      });
    });
    answer();
    await waitFor(() => {
      expect(highlighted()).toBeNull();
      expect(screen.queryByText('foreign 10')).not.toBeInTheDocument();
    });
    view.arrive(51);
    await screen.findByText('foreign 51');
    expect(getNewMessagesStore(view.queryClient, channelId).getState().count).toBe(0);
    await expectAt(END);
  });
  it('opens at its end again once the link has left the address', async () => {
    const { channelId, latest } = await serveChannel();
    const view = open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(middleOf(14));
    view.go();

    const refresh = () => {
      act(() => {
        void view.queryClient.invalidateQueries({ queryKey: messagesQueryKey(channelId) });
      });
    };
    latest.status = 403;
    refresh();
    await waitFor(() => {
      expect(screen.queryByText('foreign 15')).not.toBeInTheDocument();
    });
    latest.status = 200;
    refresh();
    await screen.findByText('foreign 15');
    await expectAt(END);
  });

  it('follows a message that comes while a short feed opens on its target', async () => {
    const { channelId } = await serveChannel({ count: 6 });
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get');
    height.mockReturnValue(6 * ROW);
    const view = open(channelId, 3);
    await screen.findByText('foreign 3');
    height.mockReturnValue(7 * ROW);
    view.arrive(7);
    await screen.findByText('foreign 7');
    await expectAt(7 * ROW - VIEWPORT);
    expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
  });

  it('does not show cached messages after the unread window was refused', async () => {
    const { channelId, window } = await serveChannel({ lastReadSeq: 2, liveFrom: 11 });
    window.status = 403;
    const view = open(channelId);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    view.go(25);
    expect(retry).toBeInTheDocument();
    expect(screen.queryByText('foreign 25')).not.toBeInTheDocument();

    // Access is back: the link leads to its message.
    window.status = 200;
    fireEvent.click(retry);
    await screen.findByText('foreign 25');
    await expectAt(middleOf(14));
  });
});
