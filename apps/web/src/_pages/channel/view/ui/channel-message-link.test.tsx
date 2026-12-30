import { act, configure, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MessageResponse } from '@app/contracts';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { type Ref, StrictMode } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyChannelRemoved } from '@/entities/channel';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { noteNavigation } from '@/shared/config';
import { uuidv7 } from '@/shared/lib';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import type { JumpRequest } from '../model/feed-target';
import {
  applyMessageDeletedEvent,
  applyMessageNewEvent,
  applyMessageUpdatedEvent,
  applyThreadSummary,
  messagesQueryKey,
  returnToLatestMessages,
} from '../model/messages';
import { getNewMessagesStore } from '../model/new-messages';
import { applyReactionChangedEvent } from '../model/reactions';
import { unreadWindowsKey } from '../model/unread-window';
import { ChannelMessages } from './channel-messages';

const ROW = 50;
const VIEWPORT = 300;

/**
 * After how many frames the mocked list makes its opening scroll, and what it tells of its end, which
 * it cannot find out without a layout.
 */
const opening = vi.hoisted(() => ({
  frames: 12,
  atBottom: undefined as ((atBottom: boolean) => void) | undefined,
}));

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
    opening.atBottom = props.atBottomStateChange;
    const openingRef = useRef(props.initialTopMostItemIndex as Location);
    useEffect(() => {
      // Like the real list it keeps its rows hidden, not itself, until it has opened.
      const list = document.querySelector('[data-virtuoso-scroller]');
      list?.setAttribute('data-opening', '');
      let frames = 0;
      let frame = 0;
      const open = () => {
        frames += 1;
        if (frames < opening.frames) {
          frame = requestAnimationFrame(open);
          return;
        }
        measuredRef.current?.(40 * ROW);
        moveTo(openingRef.current);
        list?.removeAttribute('data-opening');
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

// The feed measures its short waits in `performance.now`, the mocked list opens after some frames.
// One clock for both, a step for each frame: long frames of a busy machine change nothing.
let clock = 0;
performance.now = () => clock;
const nextFrame = () => {
  clock += 16;
  requestAnimationFrame(nextFrame);
};
requestAnimationFrame(nextFrame);
// Such frames only take longer.
configure({ asyncUtilTimeout: 20_000 });
vi.setConfig({ testTimeout: 60_000 });

const hiddenRows = document.createElement('style');
hiddenRows.textContent = '[data-opening] [data-item-index] { visibility: hidden; }';
document.head.append(hiddenRows);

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

// Nor scrollIntoView, which the feed calls for a focus inside it.
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => {};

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
/** The signed-in user of the mock api. */
const ME = '019a8f00-0000-7000-8000-000000000004';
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
  ownSeq,
}: { count?: number; lastReadSeq?: number; liveFrom?: number; ownSeq?: number } = {}) {
  const url = `${API}/${SLUG}/projects/${KEY}/channels`;
  const { id } = await post<{ id: string }>(url, { name: `link-${uuidv7()}` });
  const entry = ((await (await fetch(url)).json()) as { id: string }[]).find(
    (item) => item.id === id,
  );
  let from = liveFrom;
  const all = Array.from({ length: count }, (_, index) => ({
    ...message(index + 1, id),
    ...(index + 1 === ownSeq && { authorId: ME }),
  }));
  const asked = { around: [] as string[], before: [] as string[], byId: [] as string[] };
  /** What the answers with the latest page and with an older one wait for. */
  const latest = { held: Promise.resolve(), status: 200 };
  /** The status the unread window is answered with, and its next pages. */
  const window = { status: 200, next: Promise.resolve(200), held: Promise.resolve() };
  const older = { held: Promise.resolve() };
  /** What the channel list, which tells how much is unread, waits for. */
  const list = { held: Promise.resolve() };
  /** The answer around a message id waits for `held`, and is `status` instead of the page if set. */
  const byId = { held: Promise.resolve(), status: 200, code: 'message.not_found' };
  const reads: unknown[] = [];
  server.use(
    http.post(`*/api/channels/${id}/read`, async ({ request }) => {
      reads.push(await request.json());
      return HttpResponse.json({
        channelId: id,
        lastReadSeq: '1',
        unreadCount: 0,
        mentionCount: 0,
      });
    }),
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
      const target = params.get('aroundMessageId');
      if (target !== null) {
        asked.byId.push(target);
        await byId.held;
        if (byId.status !== 200) {
          const code = byId.status === 404 ? byId.code : 'internal.unexpected';
          return HttpResponse.json(
            { statusCode: byId.status, code, message: 'refused', error: 'refused' },
            { status: byId.status },
          );
        }
        const index = all.findIndex((row) => row.id === target);
        const start = Math.max(0, index - 5);
        return HttpResponse.json({
          messages: all.slice(start, index + 5),
          hasMore: start > 0,
          hasMoreAfter: index + 5 < all.length,
        });
      }
      if (around !== null) {
        asked.around.push(around);
        await window.held;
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
        const status = await window.next;
        if (status !== 200) return refuse(status);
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
  /** A change on the server that no live event tells of. */
  const change = (seq: number, fields: Partial<MessageResponse>) => {
    Object.assign(all[seq - 1] ?? {}, fields);
  };
  return { channelId: id, change, asked, latest, older, list, window, byId, reads, grow };
}

const subject = (
  channelId: string,
  target?: number,
  sendCount = 0,
  jumpRequest: JumpRequest | null = null,
  jumpToSeq: string | null = null,
) => (
  <VirtuosoMockContext value={{ viewportHeight: 5_000, itemHeight: ROW }}>
    <ChannelMessages
      workspaceSlug={SLUG}
      channelId={channelId}
      channelProjectKey={KEY}
      targetMessageId={target === undefined ? undefined : idOf(target)}
      sendCount={sendCount}
      jumpRequest={jumpRequest}
      jumpToSeq={jumpToSeq}
    />
  </VirtuosoMockContext>
);

const END = 40 * ROW - VIEWPORT;
/** The offset with row `index` in the middle. */
const middleOf = (index: number) => index * ROW - (VIEWPORT - ROW) / 2;

const feed = () => screen.getByRole('log', { name: 'Channel messages' });
/** The row highlighted in a window, as a search hit is. */
const jumpedTo = () => document.querySelector('[data-highlighted]')?.textContent ?? null;
const NOT_FOUND = /^This message was not found/;
const feedStatus = () => screen.getByRole('status', { name: 'Message feed status' });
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

/** A promise the test settles. */
function gate() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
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
    opening.frames = 12;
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
      rerender: view.rerender,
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

  it('does not move under a finger for a message that comes while the link opens (UL-852)', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 39);
    await screen.findByText('foreign 39');
    // It comes before the feed has found out that it opened at its end.
    view.arrive();
    await screen.findByRole('button', { name: '1 new message' });
    fireEvent.touchStart(feed(), { touches: [{ clientY: 100 }] });
    await waitFor(() => {
      expect(feed().scrollTop).toBe(END);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(41 * ROW);
    // Longer than the feed takes to find out where it has opened.
    await expectAt(END);
    await expectAt(END);

    fireEvent.touchEnd(feed());
    await waitFor(() => {
      expect(feed().scrollTop).toBe(END + ROW);
    });
    expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
  });

  it('finds its end after a touch and a message, in that order, while the link opens (UL-852)', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 39);
    await waitFor(() => {
      expect(feed().scrollTop).toBe(END);
    });
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get');
    fireEvent.touchStart(feed(), { touches: [{ clientY: 100 }] });
    view.arrive();
    height.mockReturnValue(41 * ROW);
    await screen.findByRole('button', { name: '1 new message' });
    await expectAt(END);
    fireEvent.touchEnd(feed());
    await waitFor(() => {
      expect(feed().scrollTop).toBe(END + ROW);
    });
    view.arrive(42);
    height.mockReturnValue(42 * ROW);
    await screen.findByText('foreign 42');
    expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
  });

  it('stays where the scrollbar has moved it while the link opens (UL-852)', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId, 39);
    await waitFor(() => {
      expect(feed().scrollTop).toBe(END);
    });
    fireEvent.scroll(feed());
    fireEvent.pointerDown(feed(), { buttons: 1, pointerType: 'mouse' });
    feed().scrollTop = END - 20;
    fireEvent.scroll(feed());
    fireEvent.pointerUp(document.body);
    view.arrive();
    await expectAt(END - 20);
    expect(screen.getByRole('button', { name: '1 new message' })).toBeInTheDocument();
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

  /** Gives message `seq`, row `index` of its list, a height of `height`; the others are `ROW`. */
  function measureRow(seq: number, index: number, height: number) {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const isRow =
        this.hasAttribute('data-item-index') &&
        this.querySelector(`[data-message-seq="${String(seq)}"]`) !== null;
      return isRow
        ? new DOMRect(0, index * ROW - feed().scrollTop, 100, height)
        : new DOMRect(0, 0, 100, 0);
    });
  }

  it('shows a message taller than the feed from its start', async () => {
    const { channelId } = await serveChannel();
    measureRow(15, 14, VIEWPORT + 100);
    const view = open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(14 * ROW);
    view.arrive();
    expect(await screen.findByRole('button', { name: /new message/ })).toBeInTheDocument();
    expect(feed().scrollTop).toBe(14 * ROW);

    // The same in a feed that is open already, and only once: the feed is the reader's after it.
    view.go();
    feed().scrollTo({ top: 0 });
    await expectAt(0);
    view.go(15);
    await expectAt(14 * ROW);
    fireEvent.wheel(feed(), { deltaY: 100 });
    feed().scrollTo({ top: 14 * ROW + 60 });
    await expectAt(14 * ROW + 60);
  });

  it('leaves a message that fits the feed in the middle', async () => {
    const { channelId } = await serveChannel();
    measureRow(15, 14, VIEWPORT);
    open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(middleOf(14));
  });

  it('shows the start of a tall newest message, and its end when the reader comes back', async () => {
    const { channelId } = await serveChannel({ count: 80, lastReadSeq: 2, liveFrom: 41 });
    const height = VIEWPORT + 100;
    measureRow(80, 39, height);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(39 * ROW + height);
    open(channelId, 80);
    await screen.findByText('foreign 80');
    await expectAt(39 * ROW);

    fireEvent.click(screen.getByRole('button', { name: 'Go to first unread' }));
    await screen.findByText('foreign 3');
    fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
    await screen.findByText('foreign 80');
    await expectAt(39 * ROW + height - VIEWPORT);
  });

  it('shows a message taller than the window around it from its start', async () => {
    const { channelId } = await serveChannel({ count: 80, liveFrom: 41 });
    measureRow(3, 2, VIEWPORT + 100);
    open(channelId, 3);
    await screen.findByText('foreign 3');
    await expectAt(2 * ROW);
  });

  it('waits with a tall message for a list that takes long to open', async () => {
    opening.frames = 40;
    const { channelId } = await serveChannel({ count: 80, liveFrom: 41 });
    measureRow(3, 2, VIEWPORT + 100);
    open(channelId, 3);
    await screen.findByText('foreign 3');
    await waitFor(() => {
      expect(document.querySelector('[data-opening]')).not.toBeInTheDocument();
    });
    await expectAt(2 * ROW);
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

  it('tells of a message that was missing when such a link was pressed', async () => {
    const { channelId } = await serveChannel();
    const view = open(channelId);
    await screen.findByText('foreign 40');
    const list = feed();
    view.arrive(42);
    await screen.findByText('foreign 42');
    view.go(15);
    // The list was still opening.
    expect(feed()).not.toBe(list);
    await expectAt(middleOf(14));
    expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
    view.arrive(41);
    expect(await screen.findByRole('button', { name: /1 new message/ })).toBeInTheDocument();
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

    // The rows of the visit before are held back until the answer brings the message (UL-861).
    open(channelId, 45, first.queryClient);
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
    const { channelId, latest } = await serveChannel();
    const view = open(channelId, 15);
    await screen.findByText('foreign 15');
    await expectAt(middleOf(14));
    const { held, release } = gate();
    latest.held = held;
    view.reset();
    await waitFor(() => {
      expect(screen.queryByText('foreign 15')).not.toBeInTheDocument();
    });
    release();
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

  it('opens the window around the message when the refresh drops it from the feed', async () => {
    const { channelId, asked, grow } = await serveChannel({ count: 50 });
    const visit = open(channelId);
    await screen.findByText('foreign 50');
    visit.leave();
    grow(140, visit.queryClient);

    // At the end of the cached page the feed goes on to the newest messages.
    open(channelId, 50, visit.queryClient);
    await waitFor(() => {
      expect(jumpedTo()).toContain('foreign 50');
    });
    expect(asked.byId).toEqual([idOf(50)]);
  });

  /** Every row of a list that is watched for reading is on the screen of a reader who is there. */
  function readEverythingShown() {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly callback: (entries: unknown[]) => void;
        constructor(callback: (entries: unknown[]) => void) {
          this.callback = callback;
        }
        observe(target: Element) {
          queueMicrotask(() => {
            this.callback([
              {
                target,
                isIntersecting: true,
                intersectionRatio: 1,
                intersectionRect: { height: ROW },
                rootBounds: { height: VIEWPORT },
              },
            ]);
          });
        }
        unobserve() {}
        disconnect() {}
      },
    );
  }
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });

  /** Longer than a mark waits before it is sent. */
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
    });

  describe('to a message that is not in the loaded pages (UL-861)', () => {
    it('opens the window around it with one request, and shows nothing else before', async () => {
      const { channelId, asked, byId } = await serveChannel({
        lastReadSeq: 20,
        count: 80,
        liveFrom: 41,
      });
      const { held, release } = gate();
      byId.held = held;
      open(channelId, 12);
      await waitFor(() => {
        expect(asked.byId).toEqual([idOf(12)]);
      });
      expect(screen.queryByRole('log')).not.toBeInTheDocument();
      expect(feedStatus()).toHaveTextContent('Loading messages');

      release();
      await screen.findByText('foreign 12');
      expect(jumpedTo()).toContain('foreign 12');
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      await expectAt(middleOf(5));
      // Neither the page again by its seq, nor the window at the first unread message.
      expect(asked.byId).toHaveLength(1);
      expect(asked.around).toEqual([]);
    });

    it('does not ask for a message that is loaded', async () => {
      const { channelId, asked } = await serveChannel();
      open(channelId, 15);
      await screen.findByText('foreign 15');
      await expectAt(middleOf(14));
      expect(asked.byId).toEqual([]);
    });

    it('marks nothing read while it is looked up', async () => {
      readEverythingShown();
      const { channelId, asked, byId, reads } = await serveChannel({ count: 80, liveFrom: 41 });
      byId.held = gate().held;
      const view = open(channelId);
      await screen.findByText('foreign 80');
      view.go(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      // On screen at the end of the feed, but the reader has asked for another place.
      view.arrive(81);
      await screen.findByText('foreign 81');
      await settle();
      expect(reads).toEqual([]);

      // Without the link the same message is read.
      view.go();
      await waitFor(() => {
        expect(reads).toEqual([{ seq: '81' }]);
      });
    });

    it('leaves an open channel for it, and does not take the reader back there later', async () => {
      const { channelId, asked } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      view.go(12);
      await screen.findByText('foreign 12');
      expect(jumpedTo()).toContain('foreign 12');

      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 80');
      await expectAt(END);
      // The window is dropped with its rows: nothing keeps them current once it is closed.
      await waitFor(() => {
        const windows = view.queryClient.getQueriesData({ queryKey: unreadWindowsKey(channelId) });
        expect(windows.filter(([, data]) => data !== undefined)).toEqual([]);
      });
      // The older page brings the message of the link into the live feed.
      fireEvent.wheel(feed(), { deltaY: -100 });
      feed().scrollTo({ top: 0 });
      await waitFor(() => {
        expect(asked.before.at(-1)).toBe('41');
      });
      await settle();
      expect(highlighted()).toBeNull();
      expect(asked.byId).toHaveLength(1);
    });

    it('works again when the same link is opened again', async () => {
      const { channelId, asked } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId, 12);
      await screen.findByText('foreign 12');
      view.go();
      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 80');

      view.go(12);
      await waitFor(() => {
        expect(jumpedTo()).toContain('foreign 12');
      });
      expect(asked.byId).toEqual([idOf(12), idOf(12)]);
    });

    it('says that a message was not found over the channel as it opens, until told off', async () => {
      const { channelId, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      byId.status = 404;
      const view = open(channelId, 12);
      await screen.findByText('foreign 80');
      await expectAt(END);
      expect(feedStatus()).toHaveTextContent(NOT_FOUND);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
      expect(feed()).toHaveFocus();

      // Another link, then the channel's own address.
      view.go(13);
      expect(await screen.findAllByText(NOT_FOUND)).not.toHaveLength(0);
      view.go();
      expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();
    });

    it('opens at the first unread message when the link leads nowhere', async () => {
      const { channelId, asked, byId } = await serveChannel({
        lastReadSeq: 2,
        count: 80,
        liveFrom: 41,
      });
      byId.status = 404;
      open(channelId, 25);
      await screen.findByText('foreign 3');
      expect(asked.around).toEqual(['3']);
      expect(feedStatus()).toHaveTextContent(NOT_FOUND);
    });

    it('offers a retry after any other failure, and the retry opens the message', async () => {
      const { channelId, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      byId.status = 500;
      open(channelId, 12);
      await screen.findByText('foreign 80');
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(feedStatus()).toHaveTextContent("Couldn't load messages.");
      expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();

      byId.status = 200;
      fireEvent.click(retry);
      const row = await screen.findByText('foreign 12');
      expect(jumpedTo()).toContain('foreign 12');
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      await waitFor(() => {
        expect(row.closest('[data-message-seq]')).toHaveFocus();
      });
    });

    it('says that there is no connection, and opens the message once it is back', async () => {
      const { channelId, asked } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      act(() => {
        onlineManager.setOnline(false);
      });
      view.go(12);
      await waitFor(() => {
        expect(feedStatus()).toHaveTextContent("You're offline.");
      });
      // The channel stays on screen, and there is nothing to press but the way out.
      expect(screen.getByText('foreign 80')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
      expect(asked.byId).toEqual([]);

      act(() => {
        onlineManager.setOnline(true);
      });
      await screen.findByText('foreign 12');
      expect(jumpedTo()).toContain('foreign 12');
      expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
      expect(asked.byId).toHaveLength(1);
    });

    it('stays where the reader went while there was no connection', async () => {
      const { channelId, asked } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      act(() => {
        onlineManager.setOnline(false);
      });
      view.go(12);
      await screen.findByRole('button', { name: 'Dismiss' });
      view.go(12, 1);
      act(() => {
        onlineManager.setOnline(true);
      });
      await expectAt(END);
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
      expect(asked.around).toEqual([]);
    });

    it('shows the channel at the first failure, and the next attempt opens the message', async () => {
      readEverythingShown();
      const { channelId, asked, byId, reads } = await serveChannel({
        count: 80,
        lastReadSeq: 79,
        liveFrom: 41,
      });
      byId.status = 500;
      open(channelId, 12, createQueryClient());
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(asked.byId).toHaveLength(1);
      const { held, release } = gate();
      byId.held = held;
      byId.status = 200;
      await screen.findByText('foreign 80');
      await waitFor(() => {
        expect(asked.byId).toHaveLength(2);
      });
      await settle();
      expect(reads).toEqual([]);
      release();
      await screen.findByText('foreign 12');
      expect(jumpedTo()).toContain('foreign 12');
    });

    it('keeps the rows in their place when the notice comes and goes', async () => {
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.querySelector(':scope > [tabindex="-1"]') ? 40 : 0;
      });
      const { channelId, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      byId.status = 404;
      const view = open(channelId, 55);
      await screen.findByText('foreign 55');
      await expectAt(middleOf(14));
      view.go(12);
      const dismiss = await screen.findByRole('button', { name: 'Dismiss' });
      // The feed begins 40 px lower: the same rows are on the same place of the screen.
      expect(feed().scrollTop).toBe(middleOf(14) + 40);
      fireEvent.click(dismiss);
      expect(feed().scrollTop).toBe(middleOf(14));
    });

    /** The channel at its end after a failed attempt; the answer to the next one waits. */
    async function openAfterFailure(ownSeq?: number) {
      const served = await serveChannel({ count: 80, liveFrom: 41, ownSeq });
      served.byId.status = 500;
      const { held, release } = gate();
      const view = open(served.channelId, 12, createQueryClient());
      await screen.findByText('foreign 80');
      await screen.findByRole('button', { name: 'Retry' });
      // Before the frames below: when they are long, the attempts would run out during them.
      served.byId.held = held;
      served.byId.status = 200;
      await expectAt(END);
      /** The next attempt has been sent, unless the reader gave the link up, and is answered. */
      const answer = async () => {
        await settle();
        release();
        await settle();
      };
      return { ...served, view, answer };
    }
    const scrollBy = (delta: number) => {
      feed().scrollTop += delta;
      fireEvent.scroll(feed());
    };

    it.each<[string, () => void]>([
      ['a wheel', () => fireEvent.wheel(feed(), { deltaY: -200 })],
      ['a finger', () => fireEvent.touchMove(feed(), { touches: [{ clientY: 100 }] })],
      ['a key', () => fireEvent.keyDown(feed(), { key: 'PageUp' })],
      ['the scrollbar', () => fireEvent.pointerDown(feed(), { pointerType: 'mouse', buttons: 1 })],
    ])('stays where the reader scrolled with %s after a failed attempt', async (_, input) => {
      const { answer } = await openAfterFailure();
      input();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      scrollBy(-200);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      await answer();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      expect(feed().scrollTop).toBe(END - 200);
    });

    it('goes to the message after scrolls that are not by hand', async () => {
      const { answer } = await openAfterFailure();
      scrollBy(-200);
      // A press on a message, a zoom and a letter move nothing.
      fireEvent.pointerDown(screen.getByText('foreign 80'), { pointerType: 'mouse', buttons: 1 });
      fireEvent.wheel(feed(), { deltaY: -200, ctrlKey: true });
      fireEvent.keyDown(feed(), { key: 'a' });
      scrollBy(100);
      // The end of a drag of the scrollbar.
      fireEvent.pointerDown(feed(), { pointerType: 'mouse', buttons: 1 });
      fireEvent.pointerMove(document.body, { buttons: 0 });
      scrollBy(100);
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      await answer();
      await screen.findByText('foreign 12');
    });

    it('stays where the reader scrolled while there was no connection', async () => {
      const { channelId } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      act(() => {
        onlineManager.setOnline(false);
      });
      view.go(12);
      await screen.findByRole('button', { name: 'Dismiss' });
      fireEvent.wheel(feed(), { deltaY: -200 });
      scrollBy(-200);
      expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
      act(() => {
        onlineManager.setOnline(true);
      });
      await settle();
      expect(feed().scrollTop).toBe(END - 200);
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
    });

    it('keeps the Retry for a reader who scrolls after the last attempt', async () => {
      const { channelId, asked, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      byId.status = 500;
      open(channelId, 12);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      await expectAt(END);
      fireEvent.wheel(feed(), { deltaY: -200 });
      scrollBy(-200);
      expect(retry).toBeInTheDocument();

      const { held, release } = gate();
      byId.held = held;
      byId.status = 200;
      fireEvent.wheel(feed(), { deltaY: -50 });
      fireEvent.click(retry);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(2);
      });
      // The end of the scroll from before the press.
      scrollBy(-50);
      release();
      await screen.findByText('foreign 12');
      expect(jumpedTo()).toContain('foreign 12');
    });

    it('takes the focus of a pressed Retry to the feed that is scrolled meanwhile', async () => {
      const { channelId, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      byId.status = 500;
      open(channelId, 12);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      await expectAt(END);
      byId.held = gate().held;
      retry.focus();
      fireEvent.click(retry);
      await waitFor(() => {
        expect(retry).toHaveAttribute('aria-busy', 'true');
      });
      fireEvent.wheel(feed(), { deltaY: -200 });
      scrollBy(-200);
      expect(retry).not.toBeInTheDocument();
      expect(feed()).toHaveFocus();
    });

    it('keeps the editor that was opened after a failed attempt', async () => {
      const { answer } = await openAfterFailure(80);
      const row = screen.getByText('foreign 80').closest('article');
      if (!row) throw new Error('no row');
      const user = userEvent.setup();
      await user.click(within(row).getByRole('button', { name: 'Message actions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
      const editor = screen.getByRole('textbox', { name: 'Edit message' });
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      await answer();
      expect(editor).toBeInTheDocument();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
    });

    it('stays at the end for a message sent before the answer', async () => {
      const { channelId, asked, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      const { held, release } = gate();
      byId.held = held;
      view.go(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      // The channel that is open stays on screen meanwhile.
      expect(screen.getByText('foreign 80')).toBeInTheDocument();
      view.go(12, 1);
      release();
      await expectAt(END);
      expect(screen.getByText('foreign 80')).toBeInTheDocument();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
    });

    it.each([
      [404, 'channel.not_found'],
      [403, 'channel.forbidden'],
    ])('hides the channel when the lookup is refused (%i)', async (status, code) => {
      const { channelId, asked, byId, latest } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      Object.assign(byId, { status, code });
      view.go(12);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();

      // Neither a live event nor another refusal proves that the channel can be read again.
      view.arrive(81);
      latest.status = 403;
      fireEvent.click(retry);
      await settle();
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      expect(asked.byId).toHaveLength(1);

      latest.status = 200;
      byId.status = 200;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => {
        expect(jumpedTo()).toContain('foreign 12');
      });
    });

    it('keeps the refusal of the window when the answer to the link comes after it', async () => {
      const { channelId, asked, byId, window } = await serveChannel({
        count: 80,
        lastReadSeq: 2,
        liveFrom: 41,
      });
      const { promise: next, resolve: refuse } = Promise.withResolvers<number>();
      window.next = next;
      const view = open(channelId);
      await screen.findByText('foreign 3');
      const { held, release } = gate();
      byId.held = held;
      view.go(25);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      refuse(403);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      release();
      await settle();
      expect(screen.queryByText('foreign 25')).not.toBeInTheDocument();
      expect(retry).toBeInTheDocument();

      window.next = Promise.resolve(200);
      fireEvent.click(retry);
      await waitFor(() => {
        expect(jumpedTo()).toContain('foreign 25');
      });
      // The refused window was read again first.
      expect(asked.around).toEqual(['3', '3']);
    });

    it('marks nothing read while the lookup waits for a connection, but does once given up', async () => {
      readEverythingShown();
      const { channelId, reads } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      act(() => {
        onlineManager.setOnline(false);
      });
      view.go(12);
      const dismiss = await screen.findByRole('button', { name: 'Dismiss' });
      view.arrive(81);
      await screen.findByText('foreign 81');
      await settle();
      expect(reads).toEqual([]);

      fireEvent.click(dismiss);
      await waitFor(() => {
        expect(reads).toEqual([{ seq: '81' }]);
      });
    });

    it('stays where the reader scrolled during the first lookup', async () => {
      const { channelId, asked, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      const { held, release } = gate();
      byId.held = held;
      view.go(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      fireEvent.wheel(feed(), { deltaY: -200 });
      scrollBy(-200);
      release();
      await settle();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      expect(feed().scrollTop).toBe(END - 200);
    });

    it('does not take a scroll of the page for one of the reader once another link is pressed', async () => {
      const { channelId, asked, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      const { held, release } = gate();
      byId.held = held;
      view.go(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      // A turn of the wheel that has moved nothing yet.
      fireEvent.wheel(feed(), { deltaY: -200 });
      view.go(13);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(2);
      });
      scrollBy(-200);
      release();
      expect(await screen.findByText('foreign 13')).toBeInTheDocument();
    });

    it('stays at the end for a message sent before the first page has come', async () => {
      const { channelId, asked, latest } = await serveChannel({ count: 80, liveFrom: 41 });
      const { held, release } = gate();
      latest.held = held;
      const view = open(channelId, 12);
      view.go(12, 1);
      release();
      await screen.findByText('foreign 80');
      await expectAt(END);
      expect(asked.byId).toEqual([]);
    });

    it('opens the window without what was edited or deleted meanwhile', async () => {
      const { channelId, asked, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      const change = (seq: number, kind: 'edit' | 'delete', version = 2) => {
        const row = { ...message(seq, channelId), version };
        const now = new Date(1_800_000_000_000).toISOString();
        act(() => {
          if (kind === 'edit') {
            applyMessageUpdatedEvent(view.queryClient, channelId, {
              message: { ...row, body: `edited ${String(seq)} v${String(version)}`, editedAt: now },
            });
          } else {
            applyMessageDeletedEvent(view.queryClient, channelId, {
              message: { ...row, body: '', deletedAt: now },
            });
          }
        });
      };
      // The api reads its page before all of these commit: `serveChannel` never learns of them.
      change(41, 'delete');
      const { held, release } = gate();
      byId.held = held;
      view.go(38);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      change(42, 'edit');
      change(35, 'edit', 3);
      change(35, 'edit', 2);
      change(36, 'edit', 3);
      change(36, 'delete', 3);
      release();
      expect(await screen.findByText('foreign 38')).toBeInTheDocument();
      expect(screen.getByText('edited 42 v2')).toBeInTheDocument();
      expect(screen.getByText('edited 35 v3')).toBeInTheDocument();
      for (const seq of [35, 36, 41, 42]) {
        expect(screen.queryByText(`foreign ${String(seq)}`)).not.toBeInTheDocument();
      }
      expect(screen.queryByText('edited 36 v3')).not.toBeInTheDocument();
      expect(screen.getByText('foreign 37')).toBeInTheDocument();
    });

    it('opens the window with the reactions that came meanwhile (UL-903)', async () => {
      const { channelId, asked, byId } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      const { held, release } = gate();
      byId.held = held;
      view.go(38);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      act(() => {
        applyReactionChangedEvent(
          view.queryClient,
          channelId,
          {
            channelId,
            messageId: idOf(38),
            actorId: uuidv7(),
            emoji: '👍',
            added: true,
            actorReacted: true,
            reactions: [{ emoji: '👍', count: 7 }],
          },
          undefined,
        );
      });
      release();
      expect(await screen.findByText('foreign 38')).toBeInTheDocument();
      const [window] = view.queryClient.getQueriesData<{
        pages: { messages: MessageResponse[] }[];
      }>({
        queryKey: unreadWindowsKey(channelId),
      });
      const rows = window?.[1]?.pages.flatMap((page) => page.messages) ?? [];
      expect(rows.find((row) => row.id === idOf(38))?.reactions).toEqual([
        { emoji: '👍', count: 7, mine: false },
      ]);
    });

    it('keeps the threads of messages that are edited meanwhile', async () => {
      const { channelId, asked, byId, change } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      const threadOf = (replyCount: number) => ({
        replyCount,
        lastReplyAt: new Date().toISOString(),
        recentReplierIds: [],
      });
      // Only the page of the link holds this one.
      change(35, { thread: threadOf(2) });
      const { held, release } = gate();
      byId.held = held;
      view.go(38);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      act(() => {
        applyThreadSummary(view.queryClient, channelId, idOf(42), threadOf(3));
        for (const seq of [35, 42]) {
          applyMessageUpdatedEvent(view.queryClient, channelId, {
            message: { ...message(seq, channelId), version: 2, body: `edited ${String(seq)}` },
          });
        }
      });
      expect(await screen.findByText('edited 42')).toBeInTheDocument();
      expect(screen.getByText(/3 replies/)).toBeInTheDocument();
      release();
      expect(await screen.findByText('foreign 38')).toBeInTheDocument();
      expect(screen.getByText('edited 42')).toBeInTheDocument();
      expect(screen.getByText('edited 35')).toBeInTheDocument();
      expect(screen.getByText(/2 replies/)).toBeInTheDocument();
      expect(screen.getByText(/3 replies/)).toBeInTheDocument();
    });

    it('brings the open window up to date when its link is opened again', async () => {
      const { channelId, asked, change, window } = await serveChannel({
        count: 80,
        liveFrom: 41,
      });
      // The rows after it do not come: every row is on the screen here, so the window would end.
      window.next = new Promise(() => {});
      const view = open(channelId, 12);
      await screen.findByText('foreign 12');
      await expectAt(middleOf(5));
      act(() => {
        applyMessageDeletedEvent(view.queryClient, channelId, {
          message: {
            ...message(14, channelId),
            version: 5,
            body: '',
            deletedAt: new Date().toISOString(),
          },
        });
      });
      change(12, { version: 2, body: 'edited 12' });
      change(13, { version: 2, body: 'edited 13' });
      view.go();
      await settle();
      // The window stays open without the link.
      expect(screen.getByText('foreign 12')).toBeInTheDocument();
      view.go(12);
      expect(await screen.findByText('edited 12')).toBeInTheDocument();
      expect(asked.byId).toHaveLength(2);
      expect(screen.getByText('edited 13')).toBeInTheDocument();
      expect(screen.queryByText('foreign 14')).not.toBeInTheDocument();
      await expectAt(middleOf(5));
    });

    it('does not open on a page read before the reader was removed from the channel', async () => {
      const { channelId, asked, byId, latest } = await serveChannel({ count: 80, liveFrom: 41 });
      const view = open(channelId);
      await screen.findByText('foreign 80');
      const { held, release } = gate();
      byId.held = held;
      view.go(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      const answer = gate();
      latest.held = answer.held;
      latest.status = 403;
      await act(() => applyChannelRemoved(view.queryClient, { channelIds: [channelId] }));
      release();
      await settle();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      answer.release();
      await settle();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();

      // Invited back.
      latest.status = 200;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('foreign 12')).toBeInTheDocument();
    });

    it('keeps the channel hidden for a reader who comes back after the lookup was refused', async () => {
      const { channelId, byId, latest } = await serveChannel({ count: 80, liveFrom: 41 });
      const visit = open(channelId);
      await screen.findByText('foreign 80');
      Object.assign(byId, { status: 403, code: 'channel.forbidden' });
      visit.go(12);
      await screen.findByRole('button', { name: 'Retry' });
      visit.leave();
      // The refused lookup leaves the cache with its last reader.
      await settle();

      act(() => {
        onlineManager.setOnline(false);
      });
      const view = open(channelId, undefined, visit.queryClient);
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      await settle();
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

      // Nor does a refused read show them, or another visit after that.
      latest.status = 403;
      act(() => {
        onlineManager.setOnline(true);
      });
      await settle();
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      view.leave();
      latest.status = 200;
      open(channelId, undefined, visit.queryClient);
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();
      // Access is back.
      expect(await screen.findByText('foreign 80')).toBeInTheDocument();
    });

    it('writes nothing into the next channel when the answer comes after a switch', async () => {
      const first = await serveChannel({ count: 80, liveFrom: 41 });
      const second = await serveChannel({ count: 80, liveFrom: 41 });
      const { held, release } = gate();
      first.byId.held = held;
      const view = renderWithApi(subject(first.channelId, 12), {
        queryClient: createQueryClient({ retry: false }),
      });
      await waitFor(() => {
        expect(first.asked.byId).toHaveLength(1);
      });
      view.rerender(subject(second.channelId));
      await screen.findByText('foreign 80');
      release();
      await expectAt(END);
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      expect(jumpedTo()).toBeNull();
      expect(second.asked.byId).toEqual([]);
    });

    it('shows nothing of an answer that comes after a sign-out in another tab', async () => {
      startTestSession();
      const { channelId } = await serveChannel({ count: 80, liveFrom: 41 });
      const answer = holdAnswer(() =>
        HttpResponse.json({
          messages: [message(12, channelId)],
          hasMore: true,
          hasMoreAfter: true,
        }),
      );
      server.use(
        http.get(`*/api/channels/${channelId}/messages`, ({ request }) =>
          new URL(request.url).searchParams.has('aroundMessageId') ? answer.handler() : undefined,
        ),
      );
      open(channelId, 12);
      await answer.asked;
      await leaveFromAnotherTab();
      answer.answer();
      await settle();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
    });
  });
  describe('pressed again while its address is open (UL-1080)', () => {
    /** What Next does at a press of a link, whatever kind it is. */
    const pressAgain = (channelId: string, query: string) => {
      const href = `/workspaces/${SLUG}/channels/${channelId}?${query}`;
      return act(async () => {
        noteNavigation(href, 'push', { href: new URL(href, window.location.href).href });
        await Promise.resolve();
      });
    };
    const pressLink = (channelId: string, seq: number) =>
      pressAgain(channelId, `message=${idOf(seq)}`);
    const pressHit = (channelId: string, seq: number) =>
      pressAgain(channelId, `aroundSeq=${String(seq)}`);
    const showHit = (channelId: string, seq: number) =>
      renderWithApi(subject(channelId, undefined, 0, null, String(seq)), {
        queryClient: createQueryClient({ retry: false }),
      });
    const expectJumpTo = (seq: number) =>
      waitFor(() => {
        expect(jumpedTo()).toContain(`foreign ${String(seq)}`);
      });
    const noJump = () =>
      waitFor(() => {
        expect(jumpedTo()).toBeNull();
      });
    const long = { count: 80, liveFrom: 41 };

    it('goes to a loaded message each time, and lights it up again', async () => {
      const { channelId, asked } = await serveChannel();
      const view = open(channelId, 15);
      await screen.findByText('foreign 15');
      await expectAt(middleOf(14));
      const list = feed();
      for (let press = 1; press <= 2; press += 1) {
        feed().scrollTo({ top: END });
        await expectAt(END);
        await pressLink(channelId, 15);
        await expectJumpTo(15);
        expect(highlighted()).toBeNull();
        await expectAt(middleOf(14));
        // Then the lasting mark of a message whose link is in the address.
        await noJump();
        expect(highlighted()).toContain('foreign 15');
      }
      expect(feed()).toBe(list);
      expect(document.body).toHaveFocus();
      expect(asked.byId).toEqual([]);

      view.arrive();
      expect(await screen.findByRole('button', { name: /1 new message/ })).toBeInTheDocument();
      expect(feed().scrollTop).toBe(middleOf(14));
    });

    it('stays where the reader is while nobody presses it', async () => {
      const { channelId } = await serveChannel();
      const view = open(channelId, 15);
      await screen.findByText('foreign 15');
      await expectAt(middleOf(14));
      feed().scrollTo({ top: 0 });
      await expectAt(0);
      // The router renders the page of the same address anew.
      view.go(15);
      await expectAt(0);
      // Pressed for another channel.
      const href = `/workspaces/${SLUG}/channels/${channelId}?message=${idOf(15)}`;
      await act(async () => {
        noteNavigation(href, 'push', { href: `${window.location.origin}/workspaces/${SLUG}` });
        await Promise.resolve();
      });
      await expectAt(0);
    });

    it('goes to a message of the open window without a request', async () => {
      const { channelId, asked, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      open(channelId, 12);
      await expectJumpTo(12);
      await expectAt(middleOf(5));
      await noJump();
      feed().scrollTo({ top: 0 });
      await expectAt(0);

      await pressLink(channelId, 12);
      await expectJumpTo(12);
      await expectAt(middleOf(5));
      await noJump();
      // The window never keeps a mark, neither after the first press.
      expect(highlighted()).toBeNull();
      expect(asked.byId).toEqual([idOf(12)]);
    });

    it('asks for the message again once its window was closed', async () => {
      const { channelId, asked, window, change } = await serveChannel(long);
      window.next = new Promise(() => {});
      open(channelId, 12);
      await expectJumpTo(12);
      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 80');
      await expectAt(END);

      change(12, { body: 'edited meanwhile', version: 2 });
      await pressLink(channelId, 12);
      await waitFor(() => {
        expect(jumpedTo()).toContain('edited meanwhile');
      });
      await expectAt(middleOf(5));
      expect(asked.byId).toEqual([idOf(12), idOf(12)]);
    });

    it('asks once, however often it is pressed until the answer comes', async () => {
      const { channelId, asked, byId } = await serveChannel(long);
      const { held, release } = gate();
      byId.held = held;
      const view = open(channelId);
      await screen.findByText('foreign 80');
      // Also in the moment when the address has only just changed.
      view.go(12);
      await pressLink(channelId, 12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      await pressLink(channelId, 12);
      await pressLink(channelId, 12);
      release();
      await expectJumpTo(12);
      await expectAt(middleOf(5));
      expect(asked.byId).toHaveLength(1);
    });

    it('does not mount a list anew that is still opening on it', async () => {
      const { channelId } = await serveChannel();
      opening.frames = 15;
      open(channelId, 15);
      await screen.findByText('foreign 15');
      const list = feed();
      await pressLink(channelId, 15);
      expect(feed()).toBe(list);
      await expectAt(middleOf(14));
      expect(feed()).toBe(list);
    });

    it('jumps once for two quick presses, also in StrictMode', async () => {
      const { channelId, asked, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      renderWithApi(<StrictMode>{subject(channelId, 12)}</StrictMode>, {
        queryClient: createQueryClient({ retry: false }),
      });
      await expectJumpTo(12);
      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 80');
      await expectAt(END);
      const before = asked.byId.length;
      await pressLink(channelId, 12);
      await pressLink(channelId, 12);
      await expectJumpTo(12);
      await expectAt(middleOf(5));
      expect(asked.byId).toHaveLength(before + 1);
    });

    it('says again that the message was not found', async () => {
      const { channelId, asked, byId } = await serveChannel(long);
      byId.status = 404;
      open(channelId, 12);
      await screen.findByText('foreign 80');
      expect(await screen.findAllByText(NOT_FOUND)).not.toHaveLength(0);
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(screen.queryByText(NOT_FOUND)).not.toBeInTheDocument();

      await pressLink(channelId, 12);
      expect(await screen.findAllByText(NOT_FOUND)).not.toHaveLength(0);
      expect(asked.byId).toHaveLength(2);
      await expectAt(END);
    });

    it('asks again after a lookup that failed', async () => {
      const { channelId, byId } = await serveChannel(long);
      byId.status = 500;
      open(channelId, 12);
      await screen.findByRole('button', { name: 'Retry' });
      byId.status = 200;
      await pressLink(channelId, 12);
      await expectJumpTo(12);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });

    it('shows nothing of a channel that refuses, until it can be read again', async () => {
      const { channelId, window, asked } = await serveChannel({ lastReadSeq: 2, liveFrom: 11 });
      window.status = 403;
      const view = open(channelId);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      view.go(25);
      await pressLink(channelId, 25);
      await settle();
      expect(screen.queryByText('foreign 25')).not.toBeInTheDocument();
      expect(asked.byId).toEqual([]);
      window.status = 200;
      fireEvent.click(retry);
      await screen.findByText('foreign 25');
      await expectAt(middleOf(14));
    });

    it('takes the reader from a pin chosen after it', async () => {
      const { channelId } = await serveChannel();
      const view = open(channelId, 15);
      await screen.findByText('foreign 15');
      await expectAt(middleOf(14));
      view.rerender(subject(channelId, 15, 0, { channelId, messageId: idOf(30), nonce: 1 }));
      await expectJumpTo(30);
      await expectAt(middleOf(29));
      await pressLink(channelId, 15);
      await expectJumpTo(15);
      await expectAt(middleOf(14));
    });

    it('does not wait for a pin that is still looked up', async () => {
      const { channelId, asked, byId } = await serveChannel(long);
      const { held, release } = gate();
      const view = open(channelId, 55);
      await screen.findByText('foreign 55');
      await expectAt(middleOf(14));
      byId.held = held;
      view.rerender(subject(channelId, 55, 0, { channelId, messageId: idOf(12), nonce: 1 }));
      await waitFor(() => {
        expect(asked.byId).toEqual([idOf(12)]);
      });
      await pressLink(channelId, 55);
      release();
      await expectJumpTo(55);
      await expectAt(middleOf(14));
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
    });

    it('takes the focus to no row that was asked for before a search hit', async () => {
      const { channelId, window } = await serveChannel({ ...long, lastReadSeq: 2 });
      window.next = new Promise(() => {});
      showHit(channelId, 8);
      await expectJumpTo(8);
      const { held, release } = gate();
      window.held = held;
      fireEvent.click(screen.getByRole('button', { name: 'Go to first unread' }));
      await pressHit(channelId, 8);
      release();
      await expectJumpTo(8);
      await expectAt(middleOf(7));
      expect(document.activeElement?.closest('[data-message-seq]') ?? null).toBeNull();
    });

    it('opens a search hit again, in its window and after it was closed', async () => {
      const { channelId, asked, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      showHit(channelId, 8);
      await expectJumpTo(8);
      await expectAt(middleOf(7));
      await noJump();
      feed().scrollTo({ top: 0 });
      await expectAt(0);
      await pressHit(channelId, 8);
      await expectJumpTo(8);
      await expectAt(middleOf(7));
      expect(asked.around).toEqual(['8']);

      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 80');
      await expectAt(END);
      await pressHit(channelId, 8);
      await screen.findByText('foreign 8');
      await expectJumpTo(8);
      await expectAt(middleOf(7));
      expect(asked.around).toEqual(['8', '8']);
    });

    it('reads the window of a search hit again after it has failed', async () => {
      const { channelId, asked, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      window.status = 500;
      showHit(channelId, 8);
      await screen.findByRole('button', { name: 'Retry' });
      window.status = 200;
      await pressHit(channelId, 8);
      await expectJumpTo(8);
      expect(asked.around).toEqual(['8', '8']);
    });

    it('keeps a refused channel hidden at a search hit', async () => {
      const { channelId, asked, window } = await serveChannel(long);
      window.status = 403;
      showHit(channelId, 8);
      await screen.findByRole('button', { name: 'Retry' });
      window.status = 200;
      await pressHit(channelId, 8);
      await settle();
      expect(screen.queryByText('foreign 8')).not.toBeInTheDocument();
      expect(asked.around).toEqual(['8']);
    });

    describe('at a search hit whose window was closed, while the channel is refused', () => {
      /** The reader is back at the newest messages when the next refresh is refused. */
      async function refusedAfterHit(lastReadSeq = 80) {
        const served = await serveChannel({ ...long, lastReadSeq });
        const { channelId, latest, window } = served;
        window.next = new Promise(() => {});
        const view = showHit(channelId, 8);
        await expectJumpTo(8);
        fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
        await screen.findByText('foreign 80');
        await expectAt(END);
        const read = async (status: number) => {
          latest.status = status;
          await act(async () => {
            await view.queryClient.invalidateQueries({ queryKey: messagesQueryKey(channelId) });
          });
        };
        const refuse = async () => {
          await read(403);
          await screen.findByRole('button', { name: 'Retry' });
        };
        await refuse();
        return {
          ...served,
          view,
          read,
          refuse,
          retry: async () => {
            latest.status = 200;
            // Busy, it takes no press: a window may still be read.
            await waitFor(() => {
              expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
            });
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
            await waitFor(() => {
              expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
            });
          },
        };
      }
      const expectAtLatest = async () => {
        await screen.findByText('foreign 80');
        await settle();
        expect(screen.getByText('foreign 80')).toBeInTheDocument();
        expect(screen.queryByText('foreign 8')).not.toBeInTheDocument();
      };

      it('opens it once the channel can be read again, and only once', async () => {
        const { channelId, asked, read, refuse, retry, window } = await refusedAfterHit();
        const { promise: next, resolve: readOn } = Promise.withResolvers<number>();
        window.next = next;
        await pressHit(channelId, 8);
        await pressHit(channelId, 8);
        // Longer than a highlight lasts.
        await settle();
        await settle();
        await read(403);
        expect(screen.queryByText(/^foreign/)).not.toBeInTheDocument();
        expect(asked.around).toEqual(['8']);

        await retry();
        await expectJumpTo(8);
        await expectAt(middleOf(7));
        expect(asked.around).toEqual(['8', '8']);

        // The reader scrolls on to the end of the history, where the live feed takes over. The press
        // is answered: the end of a later refusal does not repeat it.
        readOn(200);
        await waitFor(() => {
          opening.atBottom?.(true);
          // The window's own button.
          expect(
            screen.queryByRole('button', { name: 'Back to latest messages' }),
          ).not.toBeInTheDocument();
        });
        await screen.findByText('foreign 80');
        await refuse();
        await retry();
        await expectAtLatest();
        expect(asked.around).toEqual(['8', '8']);
      });

      it('leaves the reader at the newest messages without a press', async () => {
        const { asked, retry } = await refusedAfterHit();
        await retry();
        await expectAtLatest();
        expect(asked.around).toEqual(['8']);
      });

      it.each<[string, { target?: number; pin?: number; sendCount?: number }]>([
        ['another address', { target: 60 }],
        ['a pin', { pin: 60 }],
        ['an own message', { sendCount: 1 }],
      ])('drops the press for %s', async (_, { target, pin, sendCount }) => {
        const { channelId, asked, retry, view } = await refusedAfterHit();
        await pressHit(channelId, 8);
        const request = pin === undefined ? null : { channelId, messageId: idOf(pin), nonce: 1 };
        view.rerender(
          subject(channelId, target, sendCount, request, target === undefined ? '8' : null),
        );
        await retry();
        await expectAtLatest();
        expect(asked.around).toEqual(['8']);
      });

      it('drops the press when the reader leaves the channel', async () => {
        const { channelId, asked, retry, view } = await refusedAfterHit();
        await pressHit(channelId, 8);
        const other = await serveChannel();
        view.rerender(subject(other.channelId));
        await screen.findByText('foreign 40');
        view.rerender(subject(channelId));
        await screen.findByRole('button', { name: 'Retry' });
        await retry();
        await settle();
        expect(asked.around.filter((seq) => seq === '8')).toHaveLength(1);
      });

      it('drops the press for the first unread message', async () => {
        const { channelId, asked, retry } = await refusedAfterHit(2);
        await pressHit(channelId, 8);
        fireEvent.click(screen.getByRole('button', { name: 'Go to first unread' }));
        await retry();
        await settle();
        expect(asked.around.filter((seq) => seq === '8')).toHaveLength(1);
      });
    });
  });

  describe('from a pin chosen in the panel (UL-865)', () => {
    interface Shown {
      target?: number;
      sendCount?: number;
      jumpToSeq?: string;
    }
    /** The channel as it is opened from its panel of pins: `choose` presses one. */
    function openWithPins(channelId: string, shown: Shown = {}, queryClient?: QueryClient) {
      const now = { ...shown };
      let request: JumpRequest | null = null;
      const element = (id = channelId) =>
        subject(id, now.target, now.sendCount, request, now.jumpToSeq ?? null);
      const view = renderWithApi(element(), {
        queryClient: queryClient ?? createQueryClient({ retry: false }),
      });
      return {
        queryClient: view.queryClient,
        choose: (seq: number) => {
          request = { channelId, messageId: idOf(seq), nonce: (request?.nonce ?? 0) + 1 };
          view.rerender(element());
        },
        go: (next: Shown) => {
          Object.assign(now, { target: undefined, jumpToSeq: undefined }, next);
          view.rerender(element());
        },
        switchTo: (id: string) => {
          view.rerender(element(id));
        },
        arrive: (seq: number) => {
          act(() => {
            const arrived = message(seq, channelId);
            applyMessageNewEvent(view.queryClient, channelId, { message: arrived }, 'someone-else');
          });
        },
      };
    }
    const rowOf = (seq: number) => screen.getByText(`foreign ${String(seq)}`).closest('article');
    /** The message is in the middle of the feed, with the highlight and the focus on it. */
    async function expectOn(seq: number, index: number) {
      await waitFor(() => {
        expect(jumpedTo()).toContain(`foreign ${String(seq)}`);
      });
      await waitFor(() => {
        expect(rowOf(seq)).toHaveFocus();
      });
      await expectAt(middleOf(index));
    }
    /** Some frames, with the requests and renders that come in them. */
    const settleFrames = (count = 5) =>
      act(async () => {
        for (let frame = 0; frame < count; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
      });
    /** An old message is there in a page that starts five rows before it. */
    const OLD = 5;
    const long = { count: 80, liveFrom: 41 };

    it('opens the window around a message older than the loaded history', async () => {
      readEverythingShown();
      const { channelId, asked, reads, window } = await serveChannel({ ...long, lastReadSeq: 79 });
      window.next = new Promise(() => {});
      window.held = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      await waitFor(() => {
        expect(reads).toEqual([{ seq: '80' }]);
      });
      view.choose(12);
      await expectOn(12, OLD);
      expect(asked.byId).toEqual([idOf(12)]);
      expect(asked.around).toEqual([]);
      expect(screen.queryByText(/further back/)).not.toBeInTheDocument();
      // A stream of new messages neither moves the reader nor is read.
      for (const seq of [81, 82, 83]) view.arrive(seq);
      await settle();
      expect(feed().scrollTop).toBe(middleOf(OLD));
      expect(reads).toHaveLength(1);
    });

    it('goes to a loaded message, and new ones do not take the reader away', async () => {
      const { channelId, asked } = await serveChannel();
      const view = openWithPins(channelId);
      await screen.findByText('foreign 40');
      await expectAt(END);
      const list = feed();
      view.choose(15);
      // In the same frame already.
      view.arrive(41);
      await expectOn(15, 14);
      expect(feed()).toBe(list);
      for (const seq of [42, 43]) view.arrive(seq);
      expect(await screen.findByRole('button', { name: /3 new messages/ })).toBeInTheDocument();
      expect(feed().scrollTop).toBe(middleOf(14));
      expect(asked.byId).toEqual([]);
      // Unlike a link, which stays in the address, a pin leaves no lasting mark on the row.
      expect(highlighted()).toBeNull();
      await waitFor(() => {
        expect(jumpedTo()).toBeNull();
      });
    });

    it('goes to the same pin again, with the highlight and the focus', async () => {
      const { channelId, asked, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      for (const [seq, index] of [
        [55, 14],
        [12, OLD],
      ] as const) {
        view.choose(seq);
        await expectOn(seq, index);
        await waitFor(() => {
          expect(jumpedTo()).toBeNull();
        });
        act(() => {
          (document.activeElement as HTMLElement).blur();
        });
        feed().scrollTo({ top: 200 });
        await expectAt(200);
        view.choose(seq);
        await expectOn(seq, index);
        await waitFor(() => {
          expect(jumpedTo()).toBeNull();
        });
      }
      // The second time the old message is in the open window.
      expect(asked.byId).toEqual([idOf(12)]);
    });

    it.each<[string, Shown]>([
      ['the window of a search hit', { jumpToSeq: '3' }],
      ['the window at the first unread message', {}],
    ])('leaves %s for a message among the newest ones', async (_, shown) => {
      readEverythingShown();
      const { channelId, asked, reads, window } = await serveChannel({ ...long, lastReadSeq: 1 });
      window.next = new Promise(() => {});
      const view = openWithPins(channelId, shown);
      await screen.findByText('foreign 3');
      await settle();
      view.choose(55);
      await expectOn(55, 14);
      expect(screen.queryByText('foreign 3')).not.toBeInTheDocument();
      expect(asked.byId).toEqual([]);
      view.arrive(81);
      expect(await screen.findByRole('button', { name: /1 new message/ })).toBeInTheDocument();
      await settle();
      expect(feed().scrollTop).toBe(middleOf(14));
      // The window showed the first ten, and nothing after them was read by the jump.
      // The live feed can send the last mark of the window once more, as it does after a link.
      const marks = reads.map((read) => Number((read as { seq: string }).seq));
      expect(Math.max(...marks)).toBe(10);
    });

    it('goes to a message of the open window without a request', async () => {
      const { channelId, asked, latest, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      // Not even the newest page has loaded.
      latest.status = 500;
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      await expectAt(0);
      view.choose(8);
      await expectOn(8, 7);
      view.choose(9);
      await expectOn(9, 8);
      expect(asked.byId).toEqual([]);
      expect(asked.around).toEqual(['3']);
    });

    it('leaves a window that has reached the newest message for the live feed', async () => {
      const { channelId, asked } = await serveChannel({ count: 110, liveFrom: 61 });
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      // The rest of the window comes page by page; the list does not show all of it at once.
      await screen.findByText('foreign 100');
      await settle();
      view.choose(85);
      await expectOn(85, 24);
      expect(screen.queryByText('foreign 3')).not.toBeInTheDocument();
      expect(asked.byId).toEqual([]);
    });

    it('shows nothing of a channel that is lost while the message is looked up', async () => {
      const { channelId, asked, byId, latest, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      const { held, release } = gate();
      byId.held = held;
      view.choose(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      latest.status = 403;
      await act(() => applyChannelRemoved(view.queryClient, { channelIds: [channelId] }));
      release();
      await settle();
      expect(screen.queryByText('foreign 12')).not.toBeInTheDocument();
      expect(screen.queryByText('foreign 80')).not.toBeInTheDocument();

      // Invited back.
      latest.status = 200;
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await expectOn(12, OLD);
    });

    it('shows a tall message of the window from its start, and only there', async () => {
      const { channelId, window } = await serveChannel({ count: 12, liveFrom: 5 });
      window.next = new Promise(() => {});
      measureRow(8, 7, VIEWPORT + 100);
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      view.choose(8);
      await waitFor(() => {
        expect(rowOf(8)).toHaveFocus();
      });
      await expectAt(7 * ROW);
      // Where the live feed has it: so short a list renders every row at once.
      measureRow(8, 3, VIEWPORT + 100);
      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 12');
      await expectAt(END);
      await settle();
      await expectAt(END);
    });

    it('goes from a message of the window to the first unread one', async () => {
      const { channelId, window } = await serveChannel({ ...long, lastReadSeq: 2 });
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 3');
      view.choose(8);
      await expectOn(8, 7);
      fireEvent.click(screen.getByRole('button', { name: 'Go to first unread' }));
      await waitFor(() => {
        expect(rowOf(3)).toHaveFocus();
      });
      await expectAt(2 * ROW);
    });

    it('asks for the message again once its window was closed', async () => {
      const { channelId, asked, change, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      view.choose(12);
      await expectOn(12, OLD);
      fireEvent.click(screen.getByRole('button', { name: 'Back to latest messages' }));
      await screen.findByText('foreign 80');
      change(12, { version: 2, body: 'edited 12' });
      view.choose(12);
      expect(await screen.findByText('edited 12')).toBeInTheDocument();
      expect(asked.byId).toHaveLength(2);
    });

    it('is not taken to the end by a message that comes as the row takes the focus', async () => {
      const { channelId } = await serveChannel();
      const view = openWithPins(channelId);
      await screen.findByText('foreign 40');
      // By the estimated heights of its rows the opening list ends right there.
      let isMeasured = false;
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() =>
        !isMeasured && document.activeElement?.getAttribute('data-message-seq') === '15'
          ? feed().scrollTop + VIEWPORT
          : 40 * ROW,
      );
      view.choose(15);
      await waitFor(() => {
        expect(rowOf(15)).toHaveFocus();
      });
      isMeasured = true;
      view.arrive(41);
      expect(await screen.findByRole('button', { name: /1 new message/ })).toBeInTheDocument();
      await expectAt(middleOf(14));
    });

    it('leaves a window before it is known how much is unread', async () => {
      const { channelId, list, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      list.held = new Promise(() => {});
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      view.choose(55);
      await expectOn(55, 14);
    });

    it('opens on a search hit again, not on a pin chosen there before', async () => {
      const { channelId, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      const expectHit = async (seq: number, top: number) => {
        await waitFor(() => {
          expect(jumpedTo()).toContain(`foreign ${String(seq)}`);
        });
        await expectAt(top);
      };
      view.choose(8);
      await expectOn(8, 7);
      view.go({ jumpToSeq: '5' });
      await expectHit(5, middleOf(4));
      // Back.
      view.go({ jumpToSeq: '3' });
      await expectHit(3, 0);

      view.choose(8);
      await expectOn(8, 7);
      view.go({});
      await screen.findByText('foreign 80');
      await expectAt(END);
      view.go({ jumpToSeq: '3' });
      await expectHit(3, 0);
    });

    it('opens on a hit at the first unread message after a pin in that window', async () => {
      const { channelId, window } = await serveChannel({ ...long, lastReadSeq: 2 });
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 3');
      view.choose(8);
      await expectOn(8, 7);
      view.go({ jumpToSeq: '3' });
      await waitFor(() => {
        expect(jumpedTo()).toContain('foreign 3');
      });
      await expectAt(0);
    });

    it('does not open the window of the next channel on a pin of this one', async () => {
      const next = await serveChannel(long);
      next.window.next = new Promise(() => {});
      const { channelId, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      view.choose(8);
      await expectOn(8, 7);
      view.switchTo(next.channelId);
      await waitFor(() => {
        expect(next.asked.around).toEqual(['3']);
      });
      await screen.findByText('foreign 3');
      await expectAt(0);
    });

    it.each<[string, Shown, boolean]>([
      ['a pin over a search hit, the feed failed', { jumpToSeq: '3' }, true],
      ['a pin over a search hit, the feed slow', { jumpToSeq: '3' }, false],
      ['a link over the first unread message, the feed failed', { target: 25 }, true],
    ])('keeps the window while the message is looked up: %s', async (_, shown, feedFails) => {
      const { channelId, asked, byId, latest, window } = await serveChannel({
        ...long,
        lastReadSeq: 2,
      });
      window.next = new Promise(() => {});
      const page = gate();
      window.held = page.held;
      const answer = gate();
      byId.held = answer.held;
      const live = gate();
      if (feedFails) latest.status = 500;
      else latest.held = live.held;
      const view = openWithPins(channelId, shown);
      await waitFor(() => {
        expect(asked.around).toEqual(['3']);
      });
      if (shown.target === undefined) view.choose(25);
      page.release();
      await screen.findByText('foreign 3');
      const seen = new Set<string>();
      const note = () => {
        if (!screen.queryByRole('log')) seen.add('no feed');
        if (feedStatus().textContent.includes("Couldn't load")) seen.add('failure');
      };
      const watcher = new MutationObserver(note);
      watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
      note();
      // The page around the feed renders for many reasons.
      for (let time = 0; time < 5; time += 1) {
        view.go({ ...shown });
        await settleFrames();
        expect(screen.getByText('foreign 3')).toBeInTheDocument();
      }
      live.release();
      answer.release();
      await screen.findByText('foreign 25');
      await expectAt(middleOf(OLD));
      watcher.disconnect();
      expect([...seen]).toEqual([]);
      expect(asked.around).toEqual(['3']);
      expect(asked.byId).toEqual([idOf(25)]);
    });

    it('tells of a failed lookup over a feed that has not loaded', async () => {
      const { channelId, byId, latest, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      latest.status = 500;
      byId.status = 404;
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      view.choose(25);
      await waitFor(() => {
        expect(feedStatus()).toHaveTextContent(NOT_FOUND);
      });
      expect(screen.getByText('foreign 3')).toBeInTheDocument();
    });

    it.each(['pin', 'link'])(
      'leaves the reader alone who scrolls up to the message of a failed %s',
      async (kind) => {
        const { channelId, byId, older } = await serveChannel(long);
        byId.status = 500;
        const view = openWithPins(channelId);
        await screen.findByText('foreign 80');
        await expectAt(END);
        const page = gate();
        older.held = page.held;
        if (kind === 'pin') view.choose(12);
        else view.go({ target: 12 });
        const retry = await screen.findByRole('button', { name: 'Retry' });
        fireEvent.wheel(feed(), { deltaY: -100 });
        feed().scrollTo({ top: 0 });
        page.release();
        await screen.findByText('foreign 12');
        await settle();
        expect(jumpedTo() ?? highlighted()).toBeNull();
        expect(feed().scrollTop).not.toBe(middleOf(11));
        // Asked for once more, it is there.
        fireEvent.click(retry);
        await waitFor(() => {
          expect(jumpedTo() ?? highlighted()).toContain('foreign 12');
        });
        await expectAt(middleOf(11));
      },
    );

    it('goes to a message of the older page that is loading, and stays there', async () => {
      const { channelId, byId, older } = await serveChannel(long);
      byId.held = new Promise(() => {});
      const page = gate();
      older.held = page.held;
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      // The feed keeps the place the reader had there while the rows above are measured.
      fireEvent.wheel(feed(), { deltaY: -100 });
      feed().scrollTo({ top: 0 });
      await expectAt(0);
      view.choose(12);
      page.release();
      await expectOn(12, 11);
    });

    it('goes to a message that the feed brings while the lookup waits for the network', async () => {
      const { channelId, asked, older } = await serveChannel(long);
      const page = gate();
      older.held = page.held;
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      fireEvent.wheel(feed(), { deltaY: -100 });
      feed().scrollTo({ top: 0 });
      await waitFor(() => {
        expect(asked.before).toEqual(['41']);
      });
      act(() => {
        onlineManager.setOnline(false);
      });
      view.choose(12);
      expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
      page.release();
      await expectOn(12, 11);
      expect(asked.byId).toEqual([]);
    });

    it('looks for an old message from a window over a feed that has not loaded', async () => {
      const { channelId, asked, latest, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      latest.status = 500;
      const view = openWithPins(channelId, { jumpToSeq: '3' });
      await screen.findByText('foreign 3');
      view.choose(25);
      await expectOn(25, OLD);
      expect(asked.byId).toEqual([idOf(25)]);
    });

    it('stays in the window when the address loses the link', async () => {
      const { channelId, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId, { target: 12 });
      await screen.findByText('foreign 12');
      view.choose(14);
      await expectOn(14, 7);
      const list = feed();
      view.go({});
      await expectAt(middleOf(7));
      expect(feed()).toBe(list);
    });

    it.each([
      ['a loaded', 55, 14],
      ['an old', 12, OLD],
    ])('opens the channel on %s message chosen before its first page', async (_, seq, index) => {
      const { channelId, latest, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const first = gate();
      latest.held = first.held;
      const view = openWithPins(channelId);
      await waitFor(() => {
        expect(feedStatus()).toHaveTextContent('Loading messages');
      });
      view.choose(seq);
      first.release();
      await expectOn(seq, index);
    });

    it.each([2, 60])(
      'goes to a pin chosen during the initial scroll of %d frames',
      async (frames) => {
        opening.frames = frames;
        const { channelId } = await serveChannel();
        const view = openWithPins(channelId);
        await screen.findByText('foreign 40');
        view.choose(15);
        await expectOn(15, 14);
        // Longer than the slowest list: its own scroll does not come after.
        await settle();
        expect(feed().scrollTop).toBe(middleOf(14));
      },
    );

    it('keeps the place when a message comes while the list opens slowly on the pin', async () => {
      opening.frames = 60;
      const { channelId } = await serveChannel();
      const view = openWithPins(channelId);
      await screen.findByText('foreign 40');
      view.choose(15);
      view.arrive(41);
      await screen.findByText('foreign 41');
      await expectOn(15, 14);
      view.arrive(42);
      await screen.findByText('foreign 42');
      await expectAt(middleOf(14));
    });

    it.each([
      ['a loaded', 55, 14],
      ['an old', 12, OLD],
    ])('goes to %s message while the first page of a window loads', async (_, seq, index) => {
      const { channelId, window } = await serveChannel({ ...long, lastReadSeq: 2 });
      window.next = new Promise(() => {});
      const page = gate();
      window.held = page.held;
      const view = openWithPins(channelId);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Go to first unread' })).toHaveAttribute(
          'data-live',
          'true',
        );
      });
      view.choose(seq);
      await expectOn(seq, index);
      page.release();
      await expectAt(middleOf(index));
      expect(screen.queryByText('foreign 3')).not.toBeInTheDocument();
    });

    it('goes to the pin chosen last', async () => {
      const { channelId, asked, byId, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      const { held, release } = gate();
      byId.held = held;
      view.choose(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      view.choose(25);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(2);
      });
      release();
      await expectOn(25, OLD);

      byId.held = new Promise(() => {});
      view.choose(12);
      view.choose(55);
      await expectOn(55, 14);
    });

    it('wins over a link still looked up, and gives way to the next address', async () => {
      const { channelId, asked, byId, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const { held, release } = gate();
      byId.held = held;
      const view = openWithPins(channelId, { target: 12 });
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      view.choose(55);
      await expectOn(55, 14);
      release();
      await settle();
      expect(feed().scrollTop).toBe(middleOf(14));

      view.choose(20);
      view.go({ target: 30 });
      await waitFor(() => {
        expect(jumpedTo()).toContain('foreign 30');
      });
      view.choose(21);
      view.go({ jumpToSeq: '3' });
      await waitFor(() => {
        expect(jumpedTo()).toContain('foreign 3');
      });
      await settle();
      expect(jumpedTo()).toContain('foreign 3');
    });

    it('says nothing in the next channel, and does not go there on the way back', async () => {
      const first = await serveChannel(long);
      const second = await serveChannel(long);
      const { held, release } = gate();
      first.byId.held = held;
      const view = openWithPins(first.channelId);
      await screen.findByText('foreign 80');
      view.choose(12);
      await waitFor(() => {
        expect(first.asked.byId).toHaveLength(1);
      });
      view.switchTo(second.channelId);
      await screen.findByText('foreign 80');
      release();
      await expectAt(END);
      view.switchTo(first.channelId);
      await screen.findByText('foreign 80');
      await expectAt(END);
      expect(first.asked.byId).toHaveLength(1);
      expect(second.asked.byId).toEqual([]);
      expect(jumpedTo()).toBeNull();
    });

    it('stays in place, with a Retry, when the message could not be looked up', async () => {
      readEverythingShown();
      const { channelId, byId, reads, window } = await serveChannel({ ...long, lastReadSeq: 2 });
      window.next = new Promise(() => {});
      byId.status = 500;
      const view = openWithPins(channelId, { jumpToSeq: '1' });
      await screen.findByText('foreign 1');
      await settle();
      const before = reads.length;
      view.choose(30);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(feedStatus()).toHaveTextContent("Couldn't load messages.");
      expect(screen.getByText('foreign 1')).toBeInTheDocument();
      expect(reads).toHaveLength(before);
      byId.status = 200;
      fireEvent.click(retry);
      await expectOn(30, OLD);

      byId.status = 404;
      view.choose(39);
      await waitFor(() => {
        expect(feedStatus()).toHaveTextContent(NOT_FOUND);
      });
      expect(screen.getByText('foreign 30')).toBeInTheDocument();
    });

    it('goes to the place of a pinned message that was deleted meanwhile', async () => {
      const { channelId, change, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      change(12, { version: 2, body: '', deletedAt: new Date().toISOString() });
      view.choose(12);
      await waitFor(() => {
        expect(document.querySelector('[data-message-seq="12"]')).toHaveFocus();
      });
      await expectAt(middleOf(OLD));
    });

    it('leaves the focus in the field where the reader types by then', async () => {
      const { channelId, asked, byId, window } = await serveChannel(long);
      window.next = new Promise(() => {});
      const field = document.createElement('textarea');
      document.body.append(field);
      const view = openWithPins(channelId);
      await screen.findByText('foreign 80');
      const { held, release } = gate();
      byId.held = held;
      view.choose(12);
      await waitFor(() => {
        expect(asked.byId).toHaveLength(1);
      });
      field.focus();
      release();
      await screen.findByText('foreign 12');
      await expectAt(middleOf(OLD));
      expect(field).toHaveFocus();
      field.remove();
    });

    it('waits with the focus until the closing panel no longer hides the page', async () => {
      const { channelId } = await serveChannel();
      const view = openWithPins(channelId);
      await screen.findByText('foreign 40');
      await expectAt(END);
      document.body.firstElementChild?.setAttribute('aria-hidden', 'true');
      const list = document.querySelector('[data-virtuoso-scroller]');
      view.choose(15);
      await waitFor(() => {
        expect(list?.scrollTop).toBe(middleOf(14));
      });
      await settle();
      expect(document.body).toHaveFocus();
      document.body.firstElementChild?.removeAttribute('aria-hidden');
      await expectOn(15, 14);
    });

    describe('while the closing panel still hides the page', () => {
      const hidePage = () => document.body.firstElementChild?.setAttribute('aria-hidden', 'true');
      /** The page is there again: whoever still waits with the focus takes it now. */
      async function expectNoFocusOn(seq: number) {
        const focused: string[] = [];
        // A row the list drops afterwards loses it again: every focus counts.
        const note = ({ target }: FocusEvent) => {
          const row = (target as Element).getAttribute('data-message-seq');
          if (row === String(seq) || target === feed()) focused.push(row ?? 'the list');
        };
        document.addEventListener('focusin', note);
        document.body.firstElementChild?.removeAttribute('aria-hidden');
        // Longer than it is waited for: the list takes the focus of a row that has not come.
        await settleFrames(130);
        document.removeEventListener('focusin', note);
        expect(focused).toEqual([]);
      }

      it.each<[string, (view: ReturnType<typeof openWithPins>) => void | Promise<void>]>([
        [
          'another link',
          (view) => {
            view.go({ target: 17 });
          },
        ],
        [
          'a cleared address',
          (view) => {
            view.go({});
          },
        ],
        [
          'another pin, still looked up',
          (view) => {
            view.choose(99);
          },
        ],
        [
          'an own message',
          (view) => {
            view.go({ target: 10, sendCount: 1 });
          },
        ],
        [
          'the newest messages',
          async (view) => {
            view.arrive(41);
            fireEvent.click(
              await screen.findByRole('button', { name: /1 new message/, hidden: true }),
            );
          },
        ],
      ])('a pin does not take the focus after %s', async (_, goOn) => {
        const { channelId, byId, window } = await serveChannel();
        // The rows stay: neither a window nor an answer takes their place.
        window.held = new Promise(() => {});
        byId.held = new Promise(() => {});
        const view = openWithPins(channelId, { target: 10 });
        await screen.findByText('foreign 10');
        await expectAt(middleOf(9));
        hidePage();
        view.choose(15);
        await waitFor(() => {
          expect(jumpedTo()).toContain('foreign 15');
        });
        await goOn(view);
        await expectNoFocusOn(15);
      });

      it('a pin does not take it in the window of a search hit', async () => {
        const { channelId, window } = await serveChannel();
        window.next = new Promise(() => {});
        const view = openWithPins(channelId);
        await screen.findByText('foreign 40');
        hidePage();
        view.choose(8);
        await waitFor(() => {
          expect(jumpedTo()).toContain('foreign 8');
        });
        view.go({ jumpToSeq: '3' });
        await waitFor(() => {
          expect(jumpedTo()).toContain('foreign 3');
        });
        await expectNoFocusOn(8);
      });

      it('a pin of the window does not take it in the live feed the reader left for', async () => {
        const { channelId, window } = await serveChannel({ count: 12, liveFrom: 5 });
        window.next = new Promise(() => {});
        const view = openWithPins(channelId, { jumpToSeq: '3' });
        await screen.findByText('foreign 3');
        hidePage();
        view.choose(8);
        await waitFor(() => {
          expect(jumpedTo()).toContain('foreign 8');
        });
        fireEvent.click(
          screen.getByRole('button', { name: 'Back to latest messages', hidden: true }),
        );
        await screen.findByText('foreign 12');
        await expectNoFocusOn(8);
      });

      it('a pin does not take it when the reader comes back from another channel', async () => {
        const next = await serveChannel();
        const { channelId } = await serveChannel();
        const view = openWithPins(channelId);
        await screen.findByText('foreign 40');
        hidePage();
        view.choose(15);
        await waitFor(() => {
          expect(jumpedTo()).toContain('foreign 15');
        });
        view.switchTo(next.channelId);
        view.switchTo(channelId);
        await expectNoFocusOn(15);
      });

      it.each<[string, (view: ReturnType<typeof openWithPins>, nextId: string) => void]>([
        [
          'a link',
          (view) => {
            view.go({ target: 10 });
          },
        ],
        [
          'a search hit',
          (view) => {
            view.go({ jumpToSeq: '3' });
          },
        ],
        [
          'a look into another channel',
          (view, nextId) => {
            view.switchTo(nextId);
            view.go({});
          },
        ],
      ])('the first unread message does not take it after %s', async (_, goOn) => {
        const { channelId, window } = await serveChannel({ lastReadSeq: 7 });
        window.next = new Promise(() => {});
        const view = openWithPins(channelId);
        await screen.findByText('foreign 40');
        await expectAt(END);
        // Served after this one has been read: the list of channels tells of the last one only.
        const next = await serveChannel();
        const list = feed();
        hidePage();
        fireEvent.click(screen.getByRole('button', { name: 'Go to first unread', hidden: true }));
        await waitFor(() => {
          expect(list.scrollTop).toBe(7 * ROW);
        });
        goOn(view, next.channelId);
        await expectNoFocusOn(8);
      });
    });

    it.each(Array.from({ length: 20 }, (_, seed) => seed + 1))(
      'ends where the reader asked last, in any order of events (%d)',
      async (seed) => {
        let state = seed * 7_919;
        const random = (below: number) => {
          state = (state * 48_271) % 2_147_483_647;
          return state % below;
        };
        readEverythingShown();
        const { channelId, byId, reads, window, latest, older } = await serveChannel({
          ...long,
          lastReadSeq: 2,
        });
        window.next = new Promise(() => {});
        // The live feed starts at message 41 all the time.
        older.held = new Promise(() => {});
        const first = gate();
        latest.held = first.held;
        const view = openWithPins(channelId);
        // The model: the message asked for last, and the row it has in the list that shows it.
        let last: { seq: number; by: 'pin' | 'link' | 'hit' } = { seq: 0, by: 'link' };
        let sent = 0;
        let newest = 80;
        const targets = [5, 8, 12, 25, 33, 45, 55, 60];
        // The first unread message is 3, too: one window for a hit, a cleared address and Back.
        const hits = [3, 5, 9];
        for (let step = 0; step < 10; step += 1) {
          opening.frames = 2 + random(40);
          const answer = gate();
          byId.held = answer.held;
          const seq = targets[random(targets.length)] ?? 12;
          const event = step === 9 ? random(3) : random(8);
          if (event === 0 || last.seq === 0) {
            view.choose(seq);
            last = { seq, by: 'pin' };
          } else if (event === 1) {
            view.go({});
            view.go({ target: seq });
            last = { seq, by: 'link' };
          } else if (event === 2) {
            const hit = hits[random(hits.length)] ?? 3;
            view.go({});
            view.go({ jumpToSeq: String(hit) });
            last = { seq: hit, by: 'hit' };
          } else if (event === 5) {
            // Straight from one address to another, as Back does.
            view.go({ jumpToSeq: '3' });
          } else if (event === 6) {
            view.go({ target: seq });
          } else if (event === 7) {
            view.go({});
          } else if (event === 3 && step > 2) {
            newest += 1;
            view.arrive(newest);
          } else {
            sent += 1;
            view.go({ sendCount: sent });
          }
          await settleFrames(random(12));
          if (step === 2) first.release();
          // Some answers come late, after the events that follow.
          if (random(2) === 0) answer.release();
          else setTimeout(answer.release, random(150));
          await settleFrames(random(12));
        }
        const { seq, by } = last;
        await waitFor(() => {
          expect(by === 'link' && seq >= 41 ? highlighted() : jumpedTo()).toContain(
            `foreign ${String(seq)}`,
          );
        });
        // Its place in the loaded rows: the first ten, the page around a message or the live feed.
        const index = Number(rowOf(seq)?.closest('[data-index]')?.getAttribute('data-index'));
        await expectAt(Math.max(0, middleOf(index)));
        if (by === 'pin') {
          await waitFor(() => {
            expect(rowOf(seq)).toHaveFocus();
          });
        }
        expect(screen.queryByText(/further back/)).not.toBeInTheDocument();
        // The first ten can be open for a while, and after them the page around message 12, which
        // ends at 16: only what stood there without a gap may be read.
        expect(reads.every((read) => Number((read as { seq: string }).seq) <= 16)).toBe(true);
      },
    );
  });

  it('follows a message that comes as soon as the feed has let go of a dropped one', async () => {
    const { channelId, list, byId, grow } = await serveChannel({ count: 50 });
    // Nor is it anywhere else: no window takes over (UL-861).
    byId.status = 404;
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

  it('asks for an old message only once a refused channel can be read again', async () => {
    const { channelId, window, asked } = await serveChannel({
      count: 80,
      lastReadSeq: 2,
      liveFrom: 41,
    });
    window.status = 403;
    const view = open(channelId);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    view.go(12);
    expect(retry).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(retry).toBeInTheDocument();
    expect(asked.byId).toEqual([]);

    window.status = 200;
    fireEvent.click(retry);
    await waitFor(() => {
      expect(jumpedTo()).toContain('foreign 12');
    });
    expect(asked.byId).toEqual([idOf(12)]);
  });

  it('leaves the reader who starts to scroll up as a short feed has opened', async () => {
    const { channelId } = await serveChannel({ count: 6 });
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get');
    height.mockReturnValue(6 * ROW);
    const view = open(channelId, 3);
    await screen.findByText('foreign 3');
    height.mockReturnValue(7 * ROW + 200);
    view.arrive(7);
    await screen.findByText('foreign 7');
    // The wheel turns all the time, and its scroll is still to come.
    const wheel = setInterval(() => fireEvent.wheel(feed(), { deltaY: -10 }), 20);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    clearInterval(wheel);
    expect(feed().scrollTop).toBe(0);
  });
});
