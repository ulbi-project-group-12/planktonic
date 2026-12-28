import { act, configure, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MessageResponse } from '@app/contracts';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import type { Ref } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyChannelRemoved } from '@/entities/channel';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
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

/** After how many frames the mocked list makes its opening scroll. */
const opening = vi.hoisted(() => ({ frames: 12 }));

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
  const window = { status: 200, next: Promise.resolve(200) };
  const older = { held: Promise.resolve() };
  /** What the channel list, which tells how much is unread, waits for. */
  const list = { held: Promise.resolve() };
  /** The answer around a message id waits for `held`, and is `status` instead of the page if set. */
  const byId = { held: Promise.resolve(), status: 200, code: 'message.not_found' };
  const reads: unknown[] = [];
  server.use(
    http.post(`*/api/channels/${id}/read`, async ({ request }) => {
      reads.push(await request.json());
      return HttpResponse.json({ lastReadSeq: '1', unreadCount: 0, mentionCount: 0 });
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

  describe('to a message that is not in the loaded pages (UL-861)', () => {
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
