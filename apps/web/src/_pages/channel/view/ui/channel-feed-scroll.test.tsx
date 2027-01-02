import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Ref } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import {
  applyMessageNewEvent,
  applyMessageUpdatedEvent,
  messagesQueryKey,
} from '../model/messages';
import { getNewMessagesStore } from '../model/new-messages';
import { MARK_READ_DELAY_MS } from '../model/read-tracker';
import { ChannelMessages } from './channel-messages';

// In its mock context the list scrolls only in its own state: `scrollToIndex` moves the element as
// well, at once and no further than its end, as it does in a browser.
const measured = vi.hoisted(() => ({
  tell: undefined as ((height: number) => void) | undefined,
}));
vi.mock('react-virtuoso', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-virtuoso')>();
  const { createElement, useImperativeHandle, useRef } = await import('react');
  const Virtuoso = ({
    ref,
    ...props
  }: VirtuosoProps<unknown, unknown> & { ref?: Ref<VirtuosoHandle> }) => {
    const innerRef = useRef<VirtuosoHandle>(null);
    measured.tell = props.totalListHeightChanged;
    useImperativeHandle(ref, () => {
      const handle = innerRef.current;
      if (!handle) throw new Error('the list has no handle');
      return {
        ...handle,
        scrollToIndex: (location) => {
          handle.scrollToIndex(location);
          const list = document.querySelector('[data-virtuoso-scroller]');
          if (!list || typeof location !== 'object' || !('index' in location)) return;
          const end = list.scrollHeight - list.clientHeight;
          list.scrollTo({
            top: location.index === 'LAST' ? end : Math.min(end, location.index * 50),
          });
        },
      };
    });
    return createElement(original.Virtuoso, { ...props, ref: innerRef });
  };
  return { ...original, Virtuoso };
});

// jsdom has no scrollBy, the way the list corrects its own offset.
(Element.prototype as { scrollBy?: (options: ScrollToOptions) => void }).scrollBy ??= function (
  this: Element,
  { top = 0 },
) {
  this.scrollTop += top;
};

// Nor scrollTo, which `scrollToIndex` of the real list ends in.
(Element.prototype as { scrollTo?: (options: ScrollToOptions) => void }).scrollTo ??= function (
  this: Element,
  { top = 0 },
) {
  this.scrollTop = top;
};

const SLUG = 'feed-scroll';
const KEY = 'WEB';
const FOREIGN_ID = '019a8f00-0000-7000-8000-000000000099';

function message(seq: number, channelId: string) {
  const n = String(seq).padStart(12, '0');
  return {
    id: `30000000-0000-7000-8000-${n}`,
    seq: String(seq),
    channelId,
    authorId: FOREIGN_ID,
    clientMsgId: `40000000-0000-7000-8000-${n}`,
    body: `foreign ${String(seq)}`,
    createdAt: new Date(1_700_000_000_000 + seq * 60_000).toISOString(),
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

async function postWorkspace() {
  await fetch('http://api.example.invalid/api/workspaces', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Feed Scroll', slug: SLUG }),
  });
}

async function postProject() {
  await fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Web Project', key: KEY }),
  });
}

async function postChannel(name: string): Promise<{ id: string }> {
  const response = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
  if (!response.ok) throw new Error(`postChannel failed: ${String(response.status)}`);
  return (await response.json()) as { id: string };
}

/**
 * A channel of `count` foreign messages. The live page answers the rows from `liveFrom` on. The
 * unread window answers `window.status`, once `window.held` settles, and the sidebar list, which decides whether
 * there is a window at all, can be held back with `listHeld`.
 */
async function serveChannel({
  count,
  lastReadSeq,
  liveFrom = 1,
  listHeld,
}: {
  count: number;
  lastReadSeq: number;
  liveFrom?: number;
  listHeld?: Promise<void>;
}) {
  const channel = await postChannel(`scroll-${uuidv7()}`);
  const rows = Array.from({ length: count }, (_, index) => message(index + 1, channel.id));
  const listResponse = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
  );
  const channels = (await listResponse.json()) as Record<string, unknown>[];
  const entry = channels.find((item) => item.id === channel.id);
  if (!entry) throw new Error('channel missing from the mock list');
  const window = { status: 500, requests: 0, held: Promise.resolve(undefined) };
  server.use(
    http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, async () => {
      await listHeld;
      return HttpResponse.json([
        {
          ...entry,
          lastReadSeq: String(lastReadSeq),
          unreadCount: count - lastReadSeq,
          mentionCount: 0,
        },
      ]);
    }),
    http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
      const params = new URL(request.url).searchParams;
      const aroundSeq = params.get('aroundSeq');
      if (aroundSeq !== null) {
        window.requests += 1;
        await window.held;
        if (window.status !== 200) {
          const { status } = window;
          return HttpResponse.json({ statusCode: status, message: 'boom' }, { status });
        }
        const around = Number(aroundSeq);
        return HttpResponse.json({
          messages: rows.slice(Math.max(0, around - 6), around + 4),
          hasMore: around > 6,
          hasMoreAfter: around + 4 < count,
        });
      }
      if (params.get('afterSeq') !== null || params.get('beforeSeq') !== null) {
        return HttpResponse.json({ messages: [], hasMore: false });
      }
      return HttpResponse.json({ messages: rows.slice(liveFrom - 1), hasMore: liveFrom > 1 });
    }),
  );
  return { channel, window, rows };
}

describe('ChannelMessages scroll (UL-830)', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace();
    await postProject();
  });

  const subject = (channelId: string, jumpToSeq: string | null = null) => (
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelMessages
        workspaceSlug={SLUG}
        channelId={channelId}
        channelProjectKey={KEY}
        jumpToSeq={jumpToSeq}
      />
    </VirtuosoMockContext>
  );

  /** A feed of 1000 px in a 300 px viewport, read to its end, with a clock the test moves. */
  async function openAtEnd(channelId: string, { last = 20, height: content = 1000 } = {}) {
    let now = 1_000_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const viewport = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(content);
    const { queryClient, rerender } = renderWithApi(subject(channelId), {
      queryClient: createQueryClient({ retry: false }),
    });
    const feed = await screen.findByRole('log', { name: 'Channel messages' });
    await screen.findByText(`foreign ${String(last)}`);
    const scrollTo = (top: number) => {
      feed.scrollTop = top;
      fireEvent.scroll(feed);
    };
    scrollTo(content - 300);
    now += 1_000;
    return {
      feed,
      queryClient,
      scrollTo,
      wait: (ms: number) => {
        now += ms;
      },
      growTo: (value: number) => {
        height.mockReturnValue(value);
      },
      resizeTo: (value: number) => {
        viewport.mockReturnValue(value);
      },
      switchTo: (nextId: string) => {
        rerender(subject(nextId));
      },
      arrive: (seq: number, into = channelId) => {
        act(() => {
          const arrived = message(seq, into);
          applyMessageNewEvent(queryClient, into, { message: arrived }, 'someone-else');
        });
      },
      pill: () => screen.queryByRole('button', { name: /new message/ }),
      restore: () => {
        for (const spy of [clock, viewport, height]) spy.mockRestore();
      },
    };
  }

  /** From now on timers and frames run only as the test moves the time; real ones again at `restore`. */
  function holdTimers() {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
    });
    return {
      pass: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
      restore: () => {
        vi.useRealTimers();
      },
    };
  }

  /** Returns the way to tell the observers of an element that it has another size. */
  function stubResizes() {
    const observers: { callback: () => void; targets: Element[] }[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly targets: Element[] = [];
        constructor(callback: () => void) {
          observers.push({ callback, targets: this.targets });
        }
        observe(target: Element) {
          this.targets.push(target);
        }
        unobserve() {
          this.targets.length = 0;
        }
        disconnect() {
          this.targets.length = 0;
        }
      },
    );
    return (element: Element) => {
      const watching = observers.filter(({ targets }) => targets.includes(element));
      expect(watching).not.toHaveLength(0);
      act(() => {
        for (const { callback } of watching) callback();
      });
    };
  }

  /** Keeps animation frames back until the test runs them; a cancelled one never runs. */
  function holdFrames() {
    const held = new Map<number, FrameRequestCallback>();
    let last = 0;
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      last += 1;
      held.set(last, callback);
      return last;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      held.delete(id);
    });
    return {
      run: () => {
        const due = [...held.values()];
        held.clear();
        act(() => {
          for (const frame of due) frame(0);
        });
      },
      restore: () => {
        request.mockRestore();
        cancel.mockRestore();
      },
    };
  }

  it('does not cancel a big scroll without input in the settle after a new message', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      // The new row is being laid out; the settle window is open.
      view.wait(100);
      // A find in the page or a screen reader cursor jumps up: no input event tells the feed.
      view.growTo(1062);
      view.scrollTo(620);
      expect(view.feed.scrollTop).toBe(620);
      view.wait(1_000);
      expect(view.feed.scrollTop).toBe(620);
      // The reader really left: the next arrival is counted, not followed.
      view.arrive(22);
      await waitFor(() => {
        expect(view.pill()).toBeInTheDocument();
      });
      expect(view.feed.scrollTop).toBe(620);
    } finally {
      view.restore();
    }
  });

  it('goes back to the end after a big correction of the list, and follows on', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      // The list corrects its offset by old sizes, far more than one row: nobody scrolled.
      view.growTo(1062);
      view.feed.scrollBy({ top: -200 });
      fireEvent.scroll(view.feed);
      expect(view.feed.scrollTop).toBe(762);
      view.arrive(22);
      await screen.findByText('foreign 22');
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it('follows on when the browser cut the offset before the next tall message', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      // The page is full: a new row takes the place of a taller old one, and the browser moves the
      // offset up to the new end by itself, after the list has reported its height (here the mocked
      // list does it, unreported as well). The scroll event comes a frame later.
      view.growTo(900);
      view.arrive(21);
      await screen.findByText('foreign 21');
      expect(view.feed.scrollTop).toBe(600);
      // By then the next, tall row already stands below.
      view.growTo(1100);
      fireEvent.scroll(view.feed);
      expect(view.feed.scrollTop).toBe(800);
      view.arrive(22);
      await screen.findByText('foreign 22');
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  // The unread bar takes 54 px, more than the slack: 246 px of the 300 px viewport are left.
  it('follows on when rows measure shorter in the frame the unread bar appears', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.growTo(1030);
      view.arrive(21);
      await screen.findByText('foreign 21');
      expect(view.feed.scrollTop).toBe(730);
      // The browser cuts the offset to the new end before the bar takes its height.
      view.growTo(1000);
      view.resizeTo(246);
      view.scrollTo(700);
      view.arrive(22);
      await screen.findByText('foreign 22');
      expect(view.pill()).not.toBeInTheDocument();
      expect(view.feed.scrollTop).toBe(754);
    } finally {
      view.restore();
    }
  });

  it('shows the last message of a batch when the unread bar appears and nothing follows', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.growTo(1700);
      act(() => {
        for (let seq = 21; seq <= 30; seq += 1) {
          const arrived = message(seq, channel.id);
          applyMessageNewEvent(view.queryClient, channel.id, { message: arrived }, 'someone-else');
        }
      });
      await screen.findByText('foreign 30');
      expect(view.feed.scrollTop).toBe(1400);
      // No later message would bring the feed back, and no pill says that one is hidden.
      view.growTo(1678);
      view.resizeTo(246);
      view.scrollTo(1378);
      expect(view.feed.scrollTop).toBe(1432);
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it('stays at the end when the unread bar appears long after the last follow', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      // A slow device: the scroll event comes after the settle, at the offset of the follow.
      view.wait(400);
      view.resizeTo(246);
      view.scrollTo(700);
      expect(view.feed.scrollTop).toBe(754);
      view.arrive(22);
      await screen.findByText('foreign 22');
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it('stays at the end while the composer grows line by line, also after a click', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.pointerDown(screen.getByText('foreign 20'));
      for (const viewport of [240, 180, 120]) {
        view.resizeTo(viewport);
        fireEvent.scroll(view.feed);
        expect(view.feed.scrollTop).toBe(1000 - viewport);
      }
      view.arrive(21);
      await screen.findByText('foreign 21');
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it.each([
    {
      how: 'a wheel step',
      top: 660,
      input: (feed: HTMLElement) => fireEvent.wheel(feed, { deltaY: -40 }),
    },
    {
      how: 'a scrollbar drag',
      top: 660,
      input: (feed: HTMLElement) => fireEvent.pointerDown(feed),
    },
    { how: 'a jump with no input', top: 400, input: () => undefined },
  ])('lets $how up win in the frame the unread bar appears', async ({ top, input }) => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      input(view.feed);
      view.resizeTo(246);
      view.scrollTo(top);
      expect(view.feed.scrollTop).toBe(top);
      view.arrive(22);
      await waitFor(() => {
        expect(view.pill()).toBeInTheDocument();
      });
      expect(view.feed.scrollTop).toBe(top);
    } finally {
      view.restore();
    }
  });

  it.each([
    { how: 'keeps a drag of one pixel up', top: 699, expected: 699 },
    { how: 'takes a part of a pixel for rounding, not for a drag', top: 699.6, expected: 754 },
  ])('$how in the frame the unread bar appears', async ({ top, expected }) => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.pointerDown(view.feed);
      view.resizeTo(246);
      view.scrollTo(top);
      // Under the reader's hand the feed makes no scroll of its own.
      expect(view.feed.scrollTop).toBe(top);
      fireEvent.pointerUp(document.body);
      expect(view.feed.scrollTop).toBe(expected);
    } finally {
      view.restore();
    }
  });

  it('does not pull the feed down while a wheel step up is on its way and the bar appears', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      // The wheel is known before it has moved the feed.
      fireEvent.wheel(view.feed, { deltaY: -40 });
      view.resizeTo(246);
      view.scrollTo(700);
      expect(view.feed.scrollTop).toBe(700);
      view.scrollTo(660);
      expect(view.feed.scrollTop).toBe(660);
    } finally {
      view.restore();
    }
  });

  it('keeps a small scroll without input in a feed of the same height', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.scrollTo(670);
      expect(view.feed.scrollTop).toBe(670);
    } finally {
      view.restore();
    }
  });

  it.each([
    ['a wheel step', (feed: HTMLElement) => fireEvent.wheel(feed, { deltaY: -1 })],
    ['a key', (feed: HTMLElement) => fireEvent.keyDown(feed, { key: 'ArrowUp' })],
  ])('stops following after %s of one pixel up, until the reader is back', async (_, up) => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      up(view.feed);
      view.scrollTo(699);
      view.wait(500);
      view.growTo(1060);
      view.arrive(21);
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      // The input is long over by now: time alone brings nobody back.
      view.wait(5_000);
      fireEvent.scroll(view.feed);
      view.growTo(1120);
      view.arrive(22);
      expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
      expect(view.feed.scrollTop).toBe(699);

      fireEvent.wheel(view.feed, { deltaY: 200 });
      view.scrollTo(820);
      await waitFor(() => {
        expect(view.pill()).not.toBeInTheDocument();
      });
      view.growTo(1180);
      view.arrive(23);
      await screen.findByText('foreign 23');
      expect(view.feed.scrollTop).toBe(880);
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it.each<[string, (row: HTMLElement) => void]>([
    ['a click', (row) => fireEvent.pointerDown(row, { button: 0 })],
    ['the right button', (row) => fireEvent.pointerDown(row, { button: 2 })],
    ['a key that does not scroll', (row) => fireEvent.keyDown(row, { key: 'Tab' })],
    ['a zoom with the wheel', (row) => fireEvent.wheel(row, { deltaY: -100, ctrlKey: true })],
    ['a zoom with the keys', (row) => fireEvent.keyDown(row, { key: '+', ctrlKey: true })],
    ['a wheel to the side', (row) => fireEvent.wheel(row, { deltaX: 100 })],
    ['a wheel step down', (row) => fireEvent.wheel(row, { deltaY: 100 })],
  ])('follows on after %s in a burst', async (_, press) => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    const frames = holdFrames();
    try {
      view.arrive(21);
      const row = await screen.findByText('foreign 21');
      press(row);
      // The burst leaves the feed 200 px short of its end for a moment.
      view.growTo(1200);
      fireEvent.scroll(view.feed);
      expect(view.feed.scrollTop).toBe(900);
      // The second step of a follow goes on as well: here no scroll event tells of the last row.
      view.arrive(22);
      await screen.findByText('foreign 22');
      press(row);
      view.growTo(1260);
      frames.run();
      expect(view.feed.scrollTop).toBe(960);
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      frames.restore();
      view.restore();
    }
  });

  it('does not forget a step up at a wheel to the side', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.wheel(view.feed, { deltaY: -10 });
      fireEvent.wheel(view.feed, { deltaX: 5 });
      view.scrollTo(690);
      view.wait(2_000);
      view.growTo(1060);
      view.arrive(21);
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      expect(view.feed.scrollTop).toBe(690);
    } finally {
      view.restore();
    }
  });

  it('takes a scroll after the middle button for one of the reader', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      const row = await screen.findByText('foreign 21');
      fireEvent.pointerDown(row, { button: 1 });
      view.scrollTo(690);
      expect(view.feed.scrollTop).toBe(690);
      view.wait(2_000);
      view.arrive(22);
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      expect(view.feed.scrollTop).toBe(690);
    } finally {
      view.restore();
    }
  });

  it('goes on to the end when the scroll of an input never comes', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    const timers = holdTimers();
    try {
      // The wheel turns over a block of code that scrolls by itself, and the feed grows meanwhile.
      fireEvent.wheel(view.feed, { deltaY: -40 });
      view.growTo(1060);
      view.arrive(21);
      await timers.pass(20);
      expect(view.pill()).toBeVisible();
      expect(view.feed.scrollTop).toBe(700);
      view.wait(2_000);
      await timers.pass(1_100);
      expect(view.feed.scrollTop).toBe(760);
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      timers.restore();
      view.restore();
    }
  });

  it.each([
    ['follows on', 'in place', 700],
    ['stays', 'up', 400],
  ])('%s after a focus that leaves the feed %s', async (_, where, top) => {
    const proto = Element.prototype as { scrollIntoView?: () => void };
    const original = proto.scrollIntoView;
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    proto.scrollIntoView = () => {
      view.feed.scrollTop = top;
    };
    try {
      view.arrive(21);
      const row = (await screen.findByText('foreign 21')).closest('article')!;
      view.growTo(1200);
      act(() => {
        row.focus();
      });
      fireEvent.scroll(view.feed);
      expect(view.feed.scrollTop).toBe(where === 'up' ? 400 : 900);
      view.arrive(22);
      await screen.findByText(where === 'up' ? '1 new message' : 'foreign 22');
      expect(view.pill() === null).toBe(where !== 'up');
    } finally {
      proto.scrollIntoView = original;
      view.restore();
    }
  });

  it('forgets the input of the reader who asks for the latest messages', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.wheel(view.feed, { deltaY: -400 });
      view.scrollTo(300);
      view.arrive(21);
      const pill = await screen.findByRole('button', { name: '1 new message' });
      // The wheel still turned a moment before the press.
      fireEvent.wheel(view.feed, { deltaY: -10 });
      view.wait(100);
      fireEvent.click(pill);
      expect(view.feed.scrollTop).toBe(700);
      view.growTo(1200);
      fireEvent.scroll(view.feed);
      expect(view.feed.scrollTop).toBe(900);
      view.growTo(1260);
      view.arrive(22);
      await screen.findByText('foreign 22');
      expect(view.feed.scrollTop).toBe(960);
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  describe('while the reader holds it (UL-852)', () => {
    const touch = (clientY: number) => ({ touches: [{ clientY }], targetTouches: [{ clientY }] });
    const NO_TOUCH = { touches: [], targetTouches: [] };

    /** Every call the feed makes to move itself. */
    function watchScrolls(feed: HTMLElement) {
      const scrolls = { count: 0 };
      for (const method of ['scrollTo', 'scrollBy'] as const) {
        const scroll = feed[method].bind(feed) as (...args: unknown[]) => void;
        feed[method] = (...args: unknown[]) => {
          scrolls.count += 1;
          scroll(...args);
        };
      }
      return scrolls;
    }

    async function openHeld() {
      const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
      const view = await openAtEnd(channel.id);
      const row = screen.getByText('foreign 20').closest('article')!;
      return { view, row, channel };
    }
    type View = Awaited<ReturnType<typeof openHeld>>['view'];

    async function arriveTaller(view: View, seqs: number[]) {
      for (const seq of seqs) {
        view.growTo(1000 + (seq - 20) * 60);
        view.arrive(seq);
        await screen.findByRole('button', { name: new RegExp(`^${String(seq - 20)} new message`) });
        fireEvent.scroll(view.feed);
        view.wait(700);
      }
    }

    it('does not move under a finger on a row that the list has removed', async () => {
      const { view, row } = await openHeld();
      try {
        const scrolls = watchScrolls(view.feed);
        fireEvent.touchStart(row, touch(100));
        // The list drops the row: its events do not reach the feed any more.
        row.remove();
        view.wait(1_500);
        await arriveTaller(view, [21, 22, 23]);
        expect(view.feed.scrollTop).toBe(700);
        expect(scrolls.count).toBe(0);

        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(880);
        await waitFor(() => {
          expect(view.pill()).not.toBeInTheDocument();
        });
        view.growTo(1240);
        view.arrive(24);
        await screen.findByText('foreign 24');
        expect(view.feed.scrollTop).toBe(940);
      } finally {
        view.restore();
      }
    });

    it('stays where a finger has dragged it', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.touchStart(row, touch(100));
        row.remove();
        view.wait(1_500);
        await arriveTaller(view, [21]);
        fireEvent.touchMove(row, touch(130));
        view.scrollTo(670);
        view.wait(2_000);
        fireEvent.touchEnd(row, NO_TOUCH);
        view.wait(2_000);
        view.growTo(1120);
        view.arrive(22);
        expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(670);
      } finally {
        view.restore();
      }
    });

    it('lets a fling that began as the finger left it go on', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.touchStart(row, touch(100));
        await arriveTaller(view, [21]);
        fireEvent.touchMove(row, touch(130));
        fireEvent.touchEnd(row, NO_TOUCH);
        // The first scroll comes only now.
        expect(view.feed.scrollTop).toBe(700);
        view.scrollTo(690);
        view.wait(3_000);
        view.scrollTo(300);
        view.arrive(22);
        expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(300);
      } finally {
        view.restore();
      }
    });

    it.each<[string, (row: HTMLElement) => void]>([
      [
        'a tap',
        (row) => {
          fireEvent.touchStart(row, touch(100));
          fireEvent.touchEnd(row, NO_TOUCH);
        },
      ],
      [
        'a click',
        (row) => {
          fireEvent.pointerDown(row);
          fireEvent.pointerUp(row);
        },
      ],
      [
        'a selection',
        (row) => {
          fireEvent.pointerDown(row, { buttons: 1, clientY: 100 });
          fireEvent.pointerMove(row, { buttons: 1, clientY: 200 });
          fireEvent.pointerUp(row);
        },
      ],
    ])('stays in old history after %s', async (_, press) => {
      const { view, row } = await openHeld();
      try {
        view.scrollTo(100);
        view.wait(5_000);
        press(row);
        view.growTo(1060);
        view.arrive(21);
        expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(100);
      } finally {
        view.restore();
      }
    });

    it('does not take a small step up without input back at a tap', async () => {
      const { view, row } = await openHeld();
      try {
        view.scrollTo(670);
        fireEvent.touchStart(row, touch(100));
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(670);
      } finally {
        view.restore();
      }
    });

    it('finishes a follow that a tap has cut short', async () => {
      const { view, row } = await openHeld();
      const frames = holdFrames();
      try {
        view.arrive(21);
        await screen.findByText('foreign 21');
        fireEvent.touchStart(row, touch(100));
        view.growTo(1030);
        frames.run();
        expect(view.feed.scrollTop).toBe(700);
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(730);
      } finally {
        frames.restore();
        view.restore();
      }
    });

    it('finishes a follow whose last step a tap has stopped', async () => {
      const { view, row } = await openHeld();
      const frames = holdFrames();
      try {
        view.arrive(21);
        await screen.findByText('foreign 21');
        // The row is taller than the list thought, and the finger comes before the next step.
        view.growTo(1030);
        fireEvent.touchStart(row, touch(100));
        frames.run();
        expect(view.feed.scrollTop).toBe(700);
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(730);
      } finally {
        frames.restore();
        view.restore();
      }
    });

    it('keeps a small drag of a finger whose row the list has removed', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.touchStart(row, touch(100));
        row.remove();
        view.wait(1_500);
        fireEvent.touchMove(row, touch(110));
        view.scrollTo(690);
        fireEvent.touchEnd(row, NO_TOUCH);
        view.wait(2_000);
        view.growTo(1060);
        view.arrive(21);
        expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(690);
      } finally {
        view.restore();
      }
    });

    it('does not move under a finger when the composer grows', async () => {
      const tellOfSize = stubResizes();
      const { view } = await openHeld();
      try {
        const scrolls = watchScrolls(view.feed);
        fireEvent.touchStart(view.feed, touch(100));
        view.resizeTo(246);
        tellOfSize(view.feed);
        fireEvent.scroll(view.feed);
        expect(view.feed.scrollTop).toBe(700);
        expect(scrolls.count).toBe(0);
        fireEvent.touchEnd(view.feed, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(754);
      } finally {
        view.restore();
        vi.unstubAllGlobals();
      }
    });

    it('does not hold the next channel', async () => {
      const { view, row } = await openHeld();
      server.resetHandlers();
      const { channel: next } = await serveChannel({ count: 20, lastReadSeq: 20 });
      try {
        fireEvent.touchStart(row, touch(100));
        view.switchTo(next.id);
        await waitFor(() => {
          expect(screen.getByRole('log', { name: 'Channel messages' })).not.toBe(view.feed);
        });
        await screen.findByText('foreign 20');
        view.arrive(21, next.id);
        await screen.findByText('foreign 21');
        expect(view.pill()).not.toBeInTheDocument();
      } finally {
        view.restore();
      }
    });

    it('does not let the list repeat its scroll under a finger', async () => {
      const { view, row } = await openHeld();
      try {
        view.arrive(21);
        await screen.findByText('foreign 21');
        fireEvent.touchStart(row, touch(100));
        view.growTo(1060);
        // The list has measured the new row.
        view.feed.scrollTo({ top: 760 });
        expect(view.feed.scrollTop).toBe(700);
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(760);
      } finally {
        view.restore();
      }
    });

    it('keeps a slow drag of the scrollbar up while messages arrive', async () => {
      const { view } = await openHeld();
      try {
        fireEvent.pointerDown(view.feed, { buttons: 1, pointerType: 'mouse' });
        view.wait(1_500);
        for (let step = 1; step <= 8; step += 1) {
          view.scrollTo(700 - step * 10);
          view.wait(250);
          if (step % 2 === 0) {
            const seq = 20 + step / 2;
            view.growTo(1000 + (step / 2) * 60);
            view.arrive(seq);
            await screen.findByRole('button', {
              name: new RegExp(`^${String(step / 2)} new message`),
            });
          }
          expect(view.feed.scrollTop).toBe(700 - step * 10);
        }
        fireEvent.pointerUp(document.body);
        view.wait(2_000);
        view.arrive(25);
        expect(await screen.findByRole('button', { name: '5 new messages' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(620);
      } finally {
        view.restore();
      }
    });

    it('keeps the last step of a drag whose scroll event comes after its end', async () => {
      const { view } = await openHeld();
      try {
        fireEvent.pointerDown(view.feed, { buttons: 1, pointerType: 'mouse' });
        view.feed.scrollTop = 690;
        fireEvent.pointerUp(document.body);
        fireEvent.scroll(view.feed);
        view.growTo(1060);
        view.arrive(21);
        expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(690);
      } finally {
        view.restore();
      }
    });

    it('keeps a selection that scrolls it up past its edge', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.pointerDown(row, { buttons: 1, clientY: 100, pointerType: 'mouse' });
        fireEvent.pointerMove(row, { buttons: 1, clientY: 40, pointerType: 'mouse' });
        view.wait(1_500);
        await arriveTaller(view, [21]);
        view.scrollTo(695);
        view.wait(1_500);
        fireEvent.pointerUp(document.body);
        view.growTo(1120);
        view.arrive(22);
        expect(await screen.findByRole('button', { name: '2 new messages' })).toBeVisible();
        expect(view.feed.scrollTop).toBe(695);
      } finally {
        view.restore();
      }
    });

    it('goes to an own message once the finger lets go, not under it', async () => {
      const { view, channel } = await openHeld();
      // The rows change with the scroll; the feed itself stays.
      const row = view.feed;
      try {
        const me = (await (await fetch('http://api.example.invalid/api/auth/me')).json()) as {
          id: string;
        };
        view.scrollTo(300);
        fireEvent.touchStart(row, touch(100));
        view.growTo(1060);
        act(() => {
          const own = { ...message(21, channel.id), authorId: me.id };
          applyMessageNewEvent(view.queryClient, channel.id, { message: own }, me.id);
        });
        await waitFor(() => {
          expect(getNewMessagesStore(view.queryClient, channel.id).getState().seenThrough).toBe(
            21n,
          );
        });
        expect(view.feed.scrollTop).toBe(300);
        // Their own message is not a new one to them.
        expect(view.pill()).not.toBeInTheDocument();
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(760);
      } finally {
        view.restore();
      }
    });

    it('goes to the latest messages on demand although a finger was never lifted', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.touchStart(row, touch(100));
        await arriveTaller(view, [21]);
        fireEvent.click(view.pill()!);
        expect(view.feed.scrollTop).toBe(760);
        view.growTo(1120);
        view.arrive(22);
        await screen.findByText('foreign 22');
        expect(view.feed.scrollTop).toBe(820);
      } finally {
        view.restore();
      }
    });

    it('keeps the page until the scroll of a fling, or until none has come', async () => {
      const { view, row, channel } = await openHeld();
      const store = getNewMessagesStore(view.queryClient, channel.id);
      const timers = holdTimers();
      try {
        fireEvent.touchStart(row, touch(100));
        fireEvent.touchMove(row, touch(200));
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(store.getState()).toMatchObject({ isHeld: false, isReadingHistory: true });
        view.wait(1_100);
        await timers.pass(1_100);
        expect(store.getState().isReadingHistory).toBe(false);
      } finally {
        timers.restore();
        view.restore();
      }
    });

    describe('with a full page of messages', () => {
      /** 50 messages, 3000 px, read to the end: the page drops a row for each new one. */
      async function openFullPage() {
        const { channel, rows } = await serveChannel({ count: 50, lastReadSeq: 50 });
        const view = await openAtEnd(channel.id, { last: 50, height: 3000 });
        const loaded = () => {
          const key = messagesQueryKey(channel.id);
          const data = view.queryClient.getQueryData<{ pages: { messages: { seq: string }[] }[] }>(
            key,
          );
          return (data?.pages ?? [])
            .toReversed()
            .flatMap((page) => page.messages.map(({ seq }) => Number(seq)));
        };
        const serve = (seq: number) => {
          view.growTo(3000 + (seq - 50) * 60);
          rows.push(message(seq, channel.id));
        };
        const arrive = async (seq: number) => {
          serve(seq);
          view.arrive(seq);
          fireEvent.scroll(view.feed);
          view.wait(200);
          const name = new RegExp(`^${String(seq - 50)} new message`);
          await screen.findByRole('button', { name });
        };
        const store = getNewMessagesStore(view.queryClient, channel.id);
        return { view, channel, loaded, serve, arrive, store };
      }
      const seqs = (last: number) => Array.from({ length: last }, (_, index) => index + 1);

      it.each<[string, (feed: HTMLElement) => () => void]>([
        [
          'a finger',
          (feed) => {
            fireEvent.touchStart(feed, touch(100));
            return () => fireEvent.touchEnd(feed, NO_TOUCH);
          },
        ],
        [
          'a selection',
          (feed) => {
            const row = screen.getByText('foreign 50');
            fireEvent.pointerDown(row, { buttons: 1, clientY: 100, pointerType: 'mouse' });
            fireEvent.pointerMove(feed, { buttons: 1, clientY: 120, pointerType: 'mouse' });
            return () => fireEvent.pointerUp(document.body);
          },
        ],
      ])('drops no row under %s, and goes to the end after it', async (_, hold) => {
        const { view, loaded, arrive, store } = await openFullPage();
        try {
          const letGo = hold(view.feed);
          for (const seq of [51, 52]) {
            await arrive(seq);
            // From the first one on: a row that goes moves the others.
            expect(loaded()).toEqual(seqs(seq));
          }
          expect(view.feed.scrollTop).toBe(2700);

          letGo();
          expect(view.feed.scrollTop).toBe(2820);
          await waitFor(() => {
            expect(view.pill()).not.toBeInTheDocument();
          });
          // The same list, with what was selected in it.
          expect(screen.getByRole('log', { name: 'Channel messages' })).toBe(view.feed);
          expect(store.getState()).toMatchObject({ isHeld: false, isReadingHistory: false });
        } finally {
          view.restore();
        }
      });

      it('has the newest messages below a finger that dragged it up', async () => {
        const { view, loaded, arrive } = await openFullPage();
        try {
          fireEvent.touchStart(view.feed, touch(100));
          await arrive(51);
          fireEvent.touchMove(view.feed, touch(200));
          view.scrollTo(2600);
          fireEvent.touchEnd(view.feed, NO_TOUCH);
          view.wait(2_000);
          expect(view.feed.scrollTop).toBe(2600);
          expect(loaded()).toEqual(seqs(51));

          fireEvent.wheel(view.feed, { deltaY: 5_000 });
          view.scrollTo(2760);
          await waitFor(() => {
            expect(view.pill()).not.toBeInTheDocument();
          });
        } finally {
          view.restore();
        }
      });

      it('keeps the page when a refresh brings the messages, and reads the newest after it', async () => {
        const { view, channel, loaded, serve, store } = await openFullPage();
        try {
          fireEvent.touchStart(view.feed, touch(100));
          expect(store.getState().isReadingHistory).toBe(true);
          fireEvent.scroll(view.feed);
          serve(51);
          act(() => {
            void view.queryClient.invalidateQueries({ queryKey: messagesQueryKey(channel.id) });
          });
          expect(
            await screen.findByRole('button', { name: 'Back to latest messages' }),
          ).toBeVisible();
          expect(loaded()).toEqual(seqs(50));
          expect(view.feed.scrollTop).toBe(2700);

          fireEvent.touchEnd(view.feed, NO_TOUCH);
          await waitFor(() => {
            expect(loaded().at(-1)).toBe(51);
          });
        } finally {
          view.restore();
        }
      });

      // Also when the finger has gone up meanwhile, as an own message does for any reader.
      it.each([
        ['lets go', 0],
        ['has gone up and lets go', 200],
      ])('shows an own message once the finger %s of a page that a refresh kept', async (_, up) => {
        const { view, channel, loaded, serve, store } = await openFullPage();
        const me = (await (await fetch('http://api.example.invalid/api/auth/me')).json()) as {
          id: string;
        };
        try {
          fireEvent.touchStart(view.feed, touch(100));
          serve(51);
          act(() => {
            void view.queryClient.invalidateQueries({ queryKey: messagesQueryKey(channel.id) });
          });
          await screen.findByRole('button', { name: 'Back to latest messages' });
          serve(52);
          act(() => {
            const own = { ...message(52, channel.id), authorId: me.id };
            applyMessageNewEvent(view.queryClient, channel.id, { message: own }, me.id);
          });
          await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
          expect(loaded()).toEqual(seqs(50));
          expect(screen.getByRole('log', { name: 'Channel messages' })).toBe(view.feed);

          const reads = vi.fn<(event: { request: Request }) => void>();
          server.events.on('request:start', reads);
          if (up > 0) {
            fireEvent.touchMove(view.feed, touch(100 + up));
            view.scrollTo(2700 - up);
          }
          fireEvent.touchEnd(view.feed, NO_TOUCH);
          await screen.findByText('foreign 52');
          server.events.removeListener('request:start', reads);
          expect(loaded().at(-1)).toBe(52);
          const pages = reads.mock.calls.filter(([{ request }]) =>
            request.url.includes('messages?'),
          );
          expect(pages).toHaveLength(1);
          expect(store.getState().returnsOnceFree).toBe(false);
        } finally {
          view.restore();
        }
      });

      it('takes new messages again once a tap elsewhere follows a long press', async () => {
        const { view, loaded, serve, store } = await openFullPage();
        try {
          fireEvent.touchStart(view.feed, touch(100));
          fireEvent.touchCancel(view.feed, NO_TOUCH);
          expect(store.getState()).toMatchObject({ isHeld: false, isReadingHistory: true });
          fireEvent.pointerDown(document.body, { pointerType: 'touch' });
          serve(51);
          view.arrive(51);
          await screen.findByText('foreign 51');
          expect(loaded().at(-1)).toBe(51);
          expect(view.feed.scrollTop).toBe(2760);
          expect(view.pill()).not.toBeInTheDocument();
        } finally {
          view.restore();
        }
      });

      it('keeps the page under a finger also when it is to go once let go of', async () => {
        const { view, loaded, arrive, store } = await openFullPage();
        try {
          fireEvent.wheel(view.feed, { deltaY: -400 });
          view.scrollTo(2300);
          await arrive(51);
          act(() => {
            store.setState({ returnsOnceFree: true });
          });
          fireEvent.touchStart(view.feed, touch(100));
          await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
          expect(loaded()).toEqual(seqs(50));
          expect(store.getState().returnsOnceFree).toBe(true);
          fireEvent.touchEnd(view.feed, NO_TOUCH);
          expect(store.getState().returnsOnceFree).toBe(false);
        } finally {
          view.restore();
        }
      });

      it('does not leave a page of history at a tap', async () => {
        const { view, loaded, arrive } = await openFullPage();
        try {
          fireEvent.wheel(view.feed, { deltaY: -400 });
          view.scrollTo(2300);
          await arrive(51);
          view.growTo(3000);
          fireEvent.wheel(view.feed, { deltaY: 5_000 });
          view.scrollTo(2700);
          view.wait(2_000);
          fireEvent.touchStart(view.feed, touch(100));
          fireEvent.touchEnd(view.feed, NO_TOUCH);
          await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
          expect(loaded()).toEqual(seqs(50));
          expect(view.pill()).toBeVisible();
        } finally {
          view.restore();
        }
      });
    });

    it('stays with its messages counted when the browser takes the touch over', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.touchStart(row, touch(100));
        view.wait(500);
        // A long press that selects a word: the finger is still there, and nothing tells when it goes.
        fireEvent.touchCancel(row, NO_TOUCH);
        view.wait(3_000);
        await arriveTaller(view, [21, 22]);
        expect(view.feed.scrollTop).toBe(700);

        // The next tap does not take it away either, the end does.
        fireEvent.touchStart(row, touch(100));
        fireEvent.touchEnd(row, NO_TOUCH);
        expect(view.feed.scrollTop).toBe(700);
        fireEvent.wheel(view.feed, { deltaY: 500 });
        view.scrollTo(820);
        view.growTo(1180);
        view.arrive(23);
        await screen.findByText('foreign 23');
        expect(view.feed.scrollTop).toBe(880);
      } finally {
        view.restore();
      }
    });

    it('follows on from the next touch when nothing came after a long press', async () => {
      const { view, row } = await openHeld();
      try {
        fireEvent.touchStart(row, touch(100));
        fireEvent.touchCancel(row, NO_TOUCH);
        fireEvent.touchStart(row, touch(100));
        fireEvent.touchEnd(row, NO_TOUCH);
        view.growTo(1060);
        view.arrive(21);
        await screen.findByText('foreign 21');
        expect(view.feed.scrollTop).toBe(760);
      } finally {
        view.restore();
      }
    });
  });

  it('offers the way back whenever it does not follow and is away from its end', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    const back = () => screen.queryByRole('button', { name: 'Back to latest messages' });
    try {
      expect(back()).not.toBeInTheDocument();
      fireEvent.wheel(view.feed, { deltaY: -40 });
      view.scrollTo(660);
      // Left, but as good as at the end: nothing of note is below.
      expect(back()).not.toBeInTheDocument();
      fireEvent.wheel(view.feed, { deltaY: -500 });
      view.scrollTo(150);
      expect(back()).toBeVisible();
      fireEvent.wheel(view.feed, { deltaY: 600 });
      view.scrollTo(700);
      expect(back()).not.toBeInTheDocument();

      view.scrollTo(150);
      fireEvent.click(back()!);
      expect(view.feed.scrollTop).toBe(700);
      expect(back()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it('offers the way back once a message below a reader who left has grown', async () => {
    const { channel, rows } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.wheel(view.feed, { deltaY: -20 });
      view.scrollTo(680);
      // An image has loaded: nothing scrolls and nothing new is counted.
      view.growTo(1200);
      act(() => {
        applyMessageUpdatedEvent(view.queryClient, channel.id, {
          message: { ...rows[19]!, version: 2, body: 'taller' },
        });
        measured.tell?.(1200);
      });
      expect(await screen.findByRole('button', { name: 'Back to latest messages' })).toBeVisible();
      expect(view.feed.scrollTop).toBe(680);
    } finally {
      view.restore();
    }
  });

  it('marks nothing read that comes while a finger holds a full page', async () => {
    const count = 50;
    // Every row the list renders counts as on screen; it renders the newest ones only at its end.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly callback: (entries: unknown[]) => void;
        constructor(callback: (entries: unknown[]) => void) {
          this.callback = callback;
        }
        observe(target: Element) {
          const seen = { isIntersecting: true, intersectionRatio: 1 };
          const sizes = { intersectionRect: { height: 60 }, rootBounds: { height: 300 } };
          this.callback([{ target, ...seen, ...sizes }]);
        }
        unobserve() {
          return undefined;
        }
        disconnect() {
          return undefined;
        }
      },
    );
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { channel } = await serveChannel({ count, lastReadSeq: count });
    const marked: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        marked.push(((await request.json()) as { seq: string }).seq);
        return HttpResponse.json({
          lastReadSeq: String(count + 1),
          unreadCount: 0,
          mentionCount: 0,
        });
      }),
    );
    const view = await openAtEnd(channel.id, { last: count });
    const timers = holdTimers();
    const readingTime = () => timers.pass(1_300);
    try {
      fireEvent.touchStart(view.feed, { touches: [{ clientY: 100 }] });
      view.growTo(1060);
      view.arrive(count + 1);
      await readingTime();
      expect(view.pill()).toBeVisible();
      expect(marked).toEqual([]);

      fireEvent.touchEnd(view.feed);
      await readingTime();
      timers.restore();
      await waitFor(() => {
        expect(marked).toEqual([String(count + 1)]);
      });
    } finally {
      timers.restore();
      focus.mockRestore();
      view.restore();
      vi.unstubAllGlobals();
    }
  });

  it.each(Array.from({ length: 5 }, (_, seed) => seed + 1))(
    'never moves under the reader and never parks without a way back, in any order (%d)',
    async (seed) => {
      let state = seed * 7_919;
      const random = (below: number) => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
      const view = await openAtEnd(channel.id);
      const { feed } = view;
      const me = (await (await fetch('http://api.example.invalid/api/auth/me')).json()) as {
        id: string;
      };
      let content = 1000;
      let viewport = 300;
      let newest = 20;
      /** What the reader does with the feed; the model of the test. */
      let away = false as boolean;
      let wentFar = false;
      const hand = { holds: null as 'finger' | 'scrollbar' | null };
      let fingerY = 500;
      const log: string[] = [];
      const end = () => content - viewport;
      const gap = () => end() - feed.scrollTop;
      const way = () =>
        screen.queryByRole('button', { name: /new message|Back to latest messages/ });
      const timers = holdTimers();
      const flush = () => timers.pass(20);
      /** Moves of the feed itself. */
      let moves = 0;
      for (const method of ['scrollTo', 'scrollBy'] as const) {
        const scroll = feed[method].bind(feed) as (...args: unknown[]) => void;
        feed[method] = (...args: unknown[]) => {
          const before = feed.scrollTop;
          scroll(...args);
          feed.scrollTop = Math.max(0, Math.min(end(), feed.scrollTop));
          if (feed.scrollTop !== before) moves += 1;
        };
      }
      /** A scroll by the reader's hand, with the event a browser sends. */
      const scrollBy = (delta: number) => {
        const before = feed.scrollTop;
        feed.scrollTop = Math.max(0, Math.min(end(), before + delta));
        if (feed.scrollTop === before) return;
        if (feed.scrollTop < before) {
          away = true;
          wentFar = gap() > 48;
        } else if (away && (gap() < 1 || (wentFar && gap() <= 48))) away = false;
        if (away && gap() > 48) wentFar = true;
        fireEvent.scroll(feed);
      };
      const resize = () => {
        view.growTo(content);
        view.resizeTo(viewport);
        // The browser cuts an offset that lies beyond the end.
        if (gap() < 0) feed.scrollTop = end();
        if (away && gap() > 48) wentFar = true;
        // The end can come to the reader.
        if (gap() < 1 || (wentFar && gap() <= 48)) away = false;
        fireEvent.scroll(feed);
      };
      const finger = () => ({
        touches: [{ clientY: fingerY }],
        targetTouches: [{ clientY: fingerY }],
      });
      const letGo = () => {
        if (hand.holds === 'finger') {
          if (random(4) === 0) fireEvent.blur(window);
          else fireEvent.touchEnd(feed);
        }
        if (hand.holds === 'scrollbar') {
          if (random(3) === 0) fireEvent.pointerMove(document.body);
          else fireEvent.pointerUp(document.body);
        }
        hand.holds = null;
      };
      const events: [string, () => void][] = [
        [
          'an arrival',
          () => {
            newest += 1;
            content += 20 + random(80);
            resize();
            view.arrive(newest);
          },
        ],
        [
          'an own message',
          () => {
            newest += 1;
            content += 60;
            resize();
            away = false;
            act(() => {
              const own = { ...message(newest, channel.id), authorId: me.id };
              applyMessageNewEvent(view.queryClient, channel.id, { message: own }, me.id);
            });
          },
        ],
        [
          'a row grows',
          () => {
            content += random(60);
            resize();
          },
        ],
        [
          'the window or the composer changes',
          () => {
            viewport = [300, 246, 280][random(3)] ?? 300;
            resize();
          },
        ],
        [
          'a wheel step up',
          () => {
            if (hand.holds) return;
            const delta = 1 + random(random(2) === 0 ? 30 : 300);
            fireEvent.wheel(feed, { deltaY: -delta });
            scrollBy(-delta);
          },
        ],
        [
          'a wheel step down',
          () => {
            if (hand.holds) return;
            const delta = 1 + random(500);
            fireEvent.wheel(feed, { deltaY: delta });
            scrollBy(delta);
          },
        ],
        [
          'a press of a key',
          () => {
            if (hand.holds) return;
            const key = ['ArrowUp', 'ArrowDown', 'End', 'Tab', 'a'][random(5)] ?? 'a';
            fireEvent.keyDown(feed, { key });
            if (key === 'ArrowUp') scrollBy(-40);
            if (key === 'ArrowDown') scrollBy(40);
            if (key === 'End') scrollBy(5_000);
          },
        ],
        [
          'a click',
          () => {
            if (hand.holds) return;
            fireEvent.pointerDown(feed.firstElementChild!, { buttons: 1 });
            fireEvent.pointerUp(document.body);
          },
        ],
        [
          'a finger or the scrollbar',
          () => {
            if (hand.holds) return;
            hand.holds = random(2) === 0 ? 'finger' : 'scrollbar';
            if (hand.holds === 'finger') fireEvent.touchStart(feed, finger());
            else fireEvent.pointerDown(feed, { buttons: 1 });
          },
        ],
        [
          'a drag',
          () => {
            if (!hand.holds) return;
            const delta = random(200) - 120;
            if (delta === 0) return;
            if (hand.holds === 'finger') {
              fingerY -= delta;
              fireEvent.touchMove(feed, finger());
            }
            scrollBy(delta);
          },
        ],
        ['a release', letGo],
        [
          'a focus',
          () => {
            if (hand.holds) return;
            const row = feed.querySelector<HTMLElement>('article') ?? feed;
            // Into view: in place, or further up than counts as the end.
            const up = random(2) === 0 && feed.scrollTop > 300 ? 100 + random(200) : 0;
            row.scrollIntoView = () => {
              scrollBy(-up);
            };
            fireEvent.focus(row);
          },
        ],
        [
          'the button',
          () => {
            const button = way();
            if (!button) return;
            letGo();
            fireEvent.click(button);
            away = false;
          },
        ],
        [
          'a change of the tab',
          () => {
            const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            fireEvent(document, new Event('visibilitychange'));
            hidden.mockRestore();
            hand.holds = null;
          },
        ],
        ['time', () => undefined],
      ];
      try {
        for (let step = 0; step < 40; step += 1) {
          const [name, run] = events[random(events.length)]!;
          const free = hand.holds === null && !away;
          const before = moves;
          run();
          await flush();
          log.push(`${name}: ${String(feed.scrollTop)}/${String(end())} ${hand.holds ?? ''}`);
          const story = `seed ${String(seed)}\n${log.join('\n')}`;
          // Neither a held feed nor one that the reader has left moves by itself.
          if (!free && (hand.holds !== null || away)) expect(moves, story).toBe(before);
          if (away && gap() > 48) expect(way(), story).toBeInTheDocument();

          // Once the input is over the feed is at its end, or the reader has a way there.
          if (random(3) === 0) {
            view.wait(1_100);
            fireEvent.scroll(feed);
            await flush();
          }
          if (gap() > 48 && random(4) === 0) {
            view.wait(1_100);
            // Longer than the feed waits for the scroll of an input.
            await timers.pass(1_100);
            if (!away && !hand.holds) expect(gap(), story).toBeLessThanOrEqual(48);
            else expect(way(), story).toBeInTheDocument();
          }
        }
        // Nothing holds it for good: from its end it follows again.
        letGo();
        const button = way();
        if (button) fireEvent.click(button);
        view.wait(2_000);
        fireEvent.wheel(feed, { deltaY: 5_000 });
        away = false;
        feed.scrollTop = end();
        fireEvent.scroll(feed);
        content += 60;
        view.growTo(content);
        newest += 1;
        view.arrive(newest);
        await flush();
        expect(screen.getByText(`foreign ${String(newest)}`)).toBeInTheDocument();
        expect(gap(), log.join('\n')).toBeLessThanOrEqual(1);
        expect(way(), log.join('\n')).not.toBeInTheDocument();
      } finally {
        timers.restore();
        view.restore();
      }
    },
  );

  it('does not clear a message that comes before the frame that looks at the new height', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    fireEvent.wheel(view.feed, { deltaY: -400 });
    view.scrollTo(300);
    const frames = holdFrames();
    try {
      // Rows turned out shorter: the end came up to the reader. The next row is not laid out yet.
      view.growTo(600);
      act(() => {
        measured.tell?.(600);
      });
      view.arrive(21);
      const count = () => getNewMessagesStore(view.queryClient, channel.id).getState().count;
      await waitFor(() => {
        expect(count()).toBe(1);
      });
      frames.run();
      expect(count()).toBe(1);
    } finally {
      frames.restore();
      view.restore();
    }
  });

  it('does not take a small step up back when the reader trembles', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.wheel(view.feed, { deltaY: -20 });
      view.scrollTo(680);
      fireEvent.wheel(view.feed, { deltaY: 1 });
      view.scrollTo(681);
      view.wait(2_000);
      view.growTo(1060);
      view.arrive(21);
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();
      expect(view.feed.scrollTop).toBe(681);
    } finally {
      view.restore();
    }
  });

  it('keeps a small scroll without input long after the feed lost height', async () => {
    const tellOfSize = stubResizes();
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      // A touch of the wheel that moves nothing, and the unread bar while it still counts.
      fireEvent.wheel(view.feed, { deltaY: -1 });
      view.resizeTo(246);
      tellOfSize(view.feed);
      expect(view.feed.scrollTop).toBe(700);
      view.wait(2_000);
      // A find in the page: the height was lost long ago and does not explain this scroll.
      view.scrollTo(660);
      expect(view.feed.scrollTop).toBe(660);
    } finally {
      view.restore();
      vi.unstubAllGlobals();
    }
  });

  it('follows in a channel opened right after scrolling up in another one', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    // The mock list knows the second channel only without the answers of the first one.
    server.resetHandlers();
    const { channel: next } = await serveChannel({ count: 20, lastReadSeq: 20 });
    try {
      fireEvent.wheel(view.feed, { deltaY: -400 });
      view.scrollTo(300);
      expect(screen.getByRole('button', { name: 'Back to latest messages' })).toBeVisible();
      // The way back was for the feed before: it does not show over the next one, not for a moment.
      let shown = 0;
      const watcher = new MutationObserver(() => {
        if (screen.queryByText('Back to latest messages')) shown += 1;
      });
      view.switchTo(next.id);
      watcher.observe(document.body, { childList: true, subtree: true });
      await waitFor(() => {
        expect(document.querySelector(`[data-message-id="${message(20, next.id).id}"]`)).not.toBe(
          null,
        );
        expect(screen.getByRole('log', { name: 'Channel messages' })).not.toBe(view.feed);
      });
      watcher.disconnect();
      expect(shown).toBe(0);
      view.arrive(21, next.id);
      await screen.findByText('foreign 21');
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it('does not let the list repeat its scroll to the end once the reader has left it', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      view.growTo(1062);
      view.feed.scrollTo({ top: 762 });
      view.scrollTo(300);
      // Rows measured on the way up make the list scroll once more to where it was sent.
      view.feed.scrollTo({ top: 762 });
      expect(view.feed.scrollTop).toBe(300);

      // The reader asks for the end: from here the list may correct itself again.
      view.arrive(22);
      await userEvent.setup().click(await screen.findByRole('button', { name: '1 new message' }));
      view.growTo(1124);
      view.feed.scrollTo({ top: 824 });
      expect(view.feed.scrollTop).toBe(824);
    } finally {
      view.restore();
    }
  });

  it('lets the list repeat its scroll when content may have moved the feed, not the reader', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      view.growTo(1000);
      view.feed.scrollTo({ top: 700 });
      // Cut to an end at 500, and past the old one again by the time the event comes.
      view.growTo(1062);
      view.scrollTo(500);
      view.feed.scrollTo({ top: 762 });
      expect(view.feed.scrollTop).toBe(762);
    } finally {
      view.restore();
    }
  });

  it('lets the list repeat its scroll when the feed may have changed its height', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      view.growTo(1062);
      view.feed.scrollTo({ top: 762 });
      // The composer shrank and cut the offset to 562, then grew past its old height.
      view.resizeTo(280);
      view.scrollTo(562);
      view.feed.scrollTo({ top: 782 });
      expect(view.feed.scrollTop).toBe(782);
    } finally {
      view.restore();
    }
  });

  it('lets the list repeat its scroll when the offset was cut to the end before', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      view.growTo(1000);
      view.feed.scrollTo({ top: 700 });
      view.growTo(1062);
      view.feed.scrollTo({ top: 762 });
      // The feed was 1000 px once more for a moment, and has its height back at the scroll event.
      view.scrollTo(700);
      view.feed.scrollTo({ top: 762 });
      expect(view.feed.scrollTop).toBe(762);
    } finally {
      view.restore();
    }
  });

  it('lets a list make the scroll it opens with after a wheel step up', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    const feed = await screen.findByRole('log', { name: 'Channel messages' });
    const height = vi.spyOn(feed, 'scrollHeight', 'get').mockReturnValue(1000);
    const viewport = vi.spyOn(feed, 'clientHeight', 'get').mockReturnValue(300);
    try {
      // The wheel still turns from the channel before.
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTo({ top: 400 });
      expect(feed.scrollTop).toBe(400);
      // Rows measured on the way make the list correct that scroll, wherever it leads.
      fireEvent.wheel(feed, { deltaY: -100 });
      feed.scrollTo({ top: 450 });
      expect(feed.scrollTop).toBe(450);
    } finally {
      height.mockRestore();
      viewport.mockRestore();
    }
  });

  it('stays at the end when rows grow and the unread bar appears while the list opens', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const queryClient = createQueryClient({ retry: false });
    renderWithApi(subject(channel.id), { queryClient });
    const feed = await screen.findByRole('log', { name: 'Channel messages' });
    const height = vi.spyOn(feed, 'scrollHeight', 'get').mockReturnValue(1000);
    const viewport = vi.spyOn(feed, 'clientHeight', 'get').mockReturnValue(300);
    try {
      // The list opens at the end of its estimated rows; they are taller before the event comes.
      feed.scrollTo({ top: 700 });
      height.mockReturnValue(1500);
      fireEvent.scroll(feed);
      expect(feed.scrollTop).toBe(1200);
      viewport.mockReturnValue(246);
      fireEvent.scroll(feed);
      expect(feed.scrollTop).toBe(1254);
      act(() => {
        const arrived = message(21, channel.id);
        applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
      });
      await screen.findByText('foreign 21');
      expect(screen.queryByRole('button', { name: /new message/ })).not.toBeInTheDocument();
    } finally {
      height.mockRestore();
      viewport.mockRestore();
    }
  });

  it.each([
    ['a wheel step up', (feed: HTMLElement) => fireEvent.wheel(feed, { deltaY: -400 })],
    ['a click', (feed: HTMLElement) => fireEvent.pointerDown(feed)],
    ['a key', (feed: HTMLElement) => fireEvent.keyDown(feed, { key: 'PageUp' })],
  ])('opens the next channel at its end right after %s in this one', async (_, touch) => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    // The mock list knows the second channel only without the answers of the first one.
    server.resetHandlers();
    const { channel: next } = await serveChannel({ count: 20, lastReadSeq: 20 });
    try {
      touch(view.feed);
      view.switchTo(next.id);
      await waitFor(() => {
        expect(view.feed).not.toBeInTheDocument();
      });
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      feed.scrollTo({ top: 700 });
      view.growTo(1500);
      fireEvent.scroll(feed);
      expect(feed.scrollTop).toBe(1200);
    } finally {
      view.restore();
    }
  });

  it.each([
    ['with the wheel', (feed: HTMLElement) => fireEvent.wheel(feed, { deltaY: -400 })],
    ['with no input', () => undefined],
  ])('keeps a scroll up %s right after the list opened', async (_, touch) => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const queryClient = createQueryClient({ retry: false });
    renderWithApi(subject(channel.id), { queryClient });
    const feed = await screen.findByRole('log', { name: 'Channel messages' });
    const height = vi.spyOn(feed, 'scrollHeight', 'get').mockReturnValue(1000);
    const viewport = vi.spyOn(feed, 'clientHeight', 'get').mockReturnValue(300);
    try {
      feed.scrollTo({ top: 700 });
      touch(feed);
      feed.scrollTop = 300;
      fireEvent.scroll(feed);
      expect(feed.scrollTop).toBe(300);
      // Rows above are measured and the unread bar appears: still the reader's place.
      height.mockReturnValue(1500);
      viewport.mockReturnValue(246);
      fireEvent.scroll(feed);
      expect(feed.scrollTop).toBe(300);
      act(() => {
        const arrived = message(21, channel.id);
        applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
      });
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeInTheDocument();
      expect(feed.scrollTop).toBe(300);
    } finally {
      height.mockRestore();
      viewport.mockRestore();
    }
  });

  it('lets the list of the next channel open at its end after a scroll up in this one', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    // The mock list knows the second channel only without the answers of the first one.
    server.resetHandlers();
    const { channel: next } = await serveChannel({ count: 20, lastReadSeq: 20 });
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      fireEvent.wheel(view.feed, { deltaY: -400 });
      view.scrollTo(300);

      view.switchTo(next.id);
      await waitFor(() => {
        expect(view.feed).not.toBeInTheDocument();
      });
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      feed.scrollTo({ top: 700 });
      expect(feed.scrollTop).toBe(700);
    } finally {
      view.restore();
    }
  });

  it('does not let the list repeat its scroll while a wheel step up is on its way', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      view.growTo(1062);
      const before = view.feed.scrollTop;
      // The wheel is known a frame before its scroll event.
      fireEvent.wheel(view.feed, { deltaY: -400 });
      view.feed.scrollTo({ top: 762 });
      expect(view.feed.scrollTop).toBe(before);
    } finally {
      view.restore();
    }
  });

  it('follows on when content got shorter and grew again before the scroll event', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      // Cut to an end at 600, which is at 660 again by the time the event comes.
      view.growTo(960);
      view.scrollTo(600);
      expect(view.feed.scrollTop).toBe(660);
      view.arrive(22);
      await screen.findByText('foreign 22');
      expect(view.pill()).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });

  it('does not undo a big wheel step up with the next arrival of a burst', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    const frames = holdFrames();
    try {
      view.arrive(21);
      await screen.findByText('foreign 21');
      // The wheel's input is here, but its scroll event comes only a frame later.
      fireEvent.wheel(view.feed, { deltaY: -400 });
      // In between the burst brings the next message, and the feed learns of it before the
      // scroll event: it must still not start a follow, the input already says the reader is leaving.
      const arrived = message(22, channel.id);
      act(() => {
        applyMessageNewEvent(view.queryClient, channel.id, { message: arrived }, 'someone-else');
      });
      // The row is in the feed — the arrival has been processed — and still no scroll event has come.
      await screen.findByText('foreign 22');
      view.scrollTo(300);
      // Let every held correction frame run: none may take the reader's step back.
      frames.run();
      expect(view.feed.scrollTop).toBe(300);
      view.wait(1_000);
      frames.run();
      expect(view.feed.scrollTop).toBe(300);
      await waitFor(() => {
        expect(view.pill()).toBeInTheDocument();
      });
    } finally {
      frames.restore();
      view.restore();
    }
  });

  it('drops the new messages pill when measuring brings the end up to the reader', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20 });
    const view = await openAtEnd(channel.id);
    try {
      fireEvent.wheel(view.feed, { deltaY: -100 });
      view.scrollTo(400);
      view.arrive(21);
      expect(await screen.findByRole('button', { name: '1 new message' })).toBeVisible();

      // The reader wheels back down but stops short of the end, outside the slack.
      fireEvent.wheel(view.feed, { deltaY: 400 });
      view.scrollTo(640);
      expect(view.feed.scrollTop).toBe(640);
      // Rows measure shorter than their estimates: the end moves up to the reader with no scroll
      // event, and the next change of the list's height is the only sign of it.
      view.growTo(940);
      view.arrive(22);
      await waitFor(() => {
        expect(view.pill()).not.toBeInTheDocument();
      });
    } finally {
      view.restore();
    }
  });

  /** The live rows are on screen when the sidebar list arrives and sends the feed to a window. */
  async function openWindowOverLiveRows() {
    const { promise: listHeld, resolve: releaseList } = Promise.withResolvers<undefined>();
    const { channel, window, rows } = await serveChannel({
      count: 100,
      lastReadSeq: 20,
      liveFrom: 51,
      listHeld,
    });
    const { queryClient } = renderWithApi(subject(channel.id), {
      queryClient: createQueryClient({ retry: false }),
    });
    expect(await screen.findByText('foreign 100')).toBeInTheDocument();
    releaseList(undefined);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    return { channel, window, rows, queryClient, retry };
  }

  it('has one way back to the latest messages under the notice of a failed window', async () => {
    await openWindowOverLiveRows();
    const feed = screen.getByRole('log', { name: 'Channel messages' });
    const height = vi.spyOn(feed, 'scrollHeight', 'get').mockReturnValue(1000);
    const viewport = vi.spyOn(feed, 'clientHeight', 'get').mockReturnValue(300);
    try {
      fireEvent.wheel(feed, { deltaY: -500 });
      feed.scrollTop = 200;
      fireEvent.scroll(feed);
      expect(screen.getAllByRole('button', { name: 'Back to latest messages' })).toHaveLength(1);
    } finally {
      height.mockRestore();
      viewport.mockRestore();
    }
  });

  it('keeps the live rows on screen when the unread window fails, and retries on demand', async () => {
    const { window, retry } = await openWindowOverLiveRows();
    expect(screen.getByText('foreign 100')).toBeInTheDocument();
    expect(window.requests).toBe(1);

    const user = userEvent.setup();
    await user.click(retry);
    await waitFor(() => {
      expect(window.requests).toBe(2);
    });
    expect(screen.getByText('foreign 100')).toBeInTheDocument();

    window.status = 200;
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    // The window takes over once its page is there, with the first unread message in it.
    expect(await screen.findByText('foreign 21')).toBeInTheDocument();
    expect(screen.queryByText('foreign 100')).not.toBeInTheDocument();
  });

  it('keeps a busy Retry in focus while the window loads again, and announces the outcome', async () => {
    const { window, retry } = await openWindowOverLiveRows();
    const status = screen.getByRole('status', { name: 'Message feed status' });
    expect(status).toHaveTextContent("Couldn't load messages.");
    const { promise: held, resolve: answer } = Promise.withResolvers<undefined>();
    window.held = held;

    await userEvent.setup().click(retry);
    await waitFor(() => {
      expect(status).toHaveTextContent('Loading messages');
    });
    expect(retry).toBeInTheDocument();
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(retry).toHaveFocus();

    answer(undefined);
    await waitFor(() => {
      expect(status).toHaveTextContent("Couldn't load messages.");
    });
    expect(retry).toHaveFocus();
  });

  it.each([403, 404])('hides the cached rows when the window is refused with %i', async (code) => {
    const { promise: listHeld, resolve: releaseList } = Promise.withResolvers<undefined>();
    const { channel, window } = await serveChannel({
      count: 100,
      lastReadSeq: 20,
      liveFrom: 51,
      listHeld,
    });
    window.status = code;
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    expect(await screen.findByText('foreign 100')).toBeInTheDocument();
    releaseList(undefined);
    await waitFor(() => {
      expect(screen.queryByText('foreign 100')).not.toBeInTheDocument();
    });
    expect(
      await screen.findByText("Couldn't load messages.", { selector: ':not([role])' }),
    ).toBeInTheDocument();
  });

  it('asks for the window again from the Retry of a refused channel', async () => {
    const { channel, window } = await serveChannel({ count: 100, lastReadSeq: 20, liveFrom: 51 });
    window.status = 403;
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(
      screen.queryByRole('button', { name: 'Back to latest messages' }),
    ).not.toBeInTheDocument();
    window.status = 200;
    await userEvent.setup().click(retry);
    expect(await screen.findByText('foreign 21')).toBeInTheDocument();
  });

  it('keeps the Retry of a refused channel busy until its window has answered too', async () => {
    const { channel, window } = await serveChannel({ count: 100, lastReadSeq: 20, liveFrom: 51 });
    window.status = 200;
    const { queryClient } = renderWithApi(subject(channel.id), {
      queryClient: createQueryClient({ retry: false }),
    });
    expect(await screen.findByText('foreign 21')).toBeInTheDocument();
    // Access is lost with the window open: it keeps its rows, and its error while it asks again.
    window.status = 403;
    void queryClient.invalidateQueries();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const status = screen.getByRole('status', { name: 'Message feed status' });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    const asked = window.requests;
    const { promise: held, resolve: answer } = Promise.withResolvers<undefined>();
    window.held = held;

    await userEvent.setup().click(retry);
    // The live feed answers first: only the window is still on its way.
    await waitFor(() => {
      expect(window.requests).toBe(asked + 1);
      expect(queryClient.isFetching({ queryKey: messagesQueryKey(channel.id), exact: true })).toBe(
        0,
      );
    });
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveTextContent('Loading messages');

    answer(undefined);
    await waitFor(() => {
      expect(retry).not.toHaveAttribute('aria-busy', 'true');
    });
    expect(status).toHaveTextContent("Couldn't load messages.");
  });

  it('marks nothing read while a window loads over live rows or has failed', async () => {
    // Every observed row counts as on screen from the start.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly callback: (entries: unknown[]) => void;
        constructor(callback: (entries: unknown[]) => void) {
          this.callback = callback;
        }
        observe(target: Element) {
          this.callback([
            {
              target,
              isIntersecting: true,
              intersectionRatio: 1,
              intersectionRect: { height: 60 },
              rootBounds: { height: 300 },
            },
          ]);
        }
        unobserve() {
          return undefined;
        }
        disconnect() {
          return undefined;
        }
      },
    );
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { promise: listHeld, resolve: releaseList } = Promise.withResolvers<undefined>();
    const { channel, window } = await serveChannel({
      count: 100,
      lastReadSeq: 99,
      liveFrom: 51,
      listHeld,
    });
    const { promise: held, resolve: answer } = Promise.withResolvers<undefined>();
    window.held = held;
    const marked: unknown[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        marked.push(await request.json());
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const readingTime = () => act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
    try {
      const { rerender } = renderWithApi(subject(channel.id), {
        queryClient: createQueryClient({ retry: false }),
      });
      expect(await screen.findByText('foreign 100')).toBeInTheDocument();
      // A search hit far above opens a window; the last, unread message is still on screen.
      rerender(subject(channel.id, '10'));
      releaseList(undefined);
      await waitFor(() => {
        expect(window.requests).toBe(1);
      });
      await readingTime();
      expect(screen.getByText('foreign 100')).toBeInTheDocument();
      expect(marked).toEqual([]);
      answer(undefined);
      await screen.findByRole('button', { name: 'Retry' });
      await readingTime();
      expect(marked).toEqual([]);
    } finally {
      focus.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('gives up a failed unread window for the live rows', async () => {
    await openWindowOverLiveRows();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Back to latest messages' }));
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByText('foreign 100')).toBeInTheDocument();
  });

  it.each([
    ['the failed window', 'Back to latest messages'],
    ['the new messages count', '1 new message'],
  ])('leaves a history page for the newest messages from %s', async (_, name) => {
    const { channel, rows, queryClient } = await openWindowOverLiveRows();
    // The reader is away from the end of a full page: the next message pins the page as history.
    getNewMessagesStore(queryClient, channel.id).setState({ isReadingHistory: true });
    const arrived = message(101, channel.id);
    rows.push(arrived);
    act(() => {
      applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
    });
    await screen.findByRole('button', { name: '1 new message' });
    expect(screen.queryByText('foreign 101')).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole('button', { name }));
    expect(await screen.findByText('foreign 101')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    // The feed is live again: the next message is shown, not only counted.
    act(() => {
      const next = message(102, channel.id);
      applyMessageNewEvent(queryClient, channel.id, { message: next }, 'someone-else');
    });
    expect(await screen.findByText('foreign 102')).toBeInTheDocument();
  });

  it('gives up a window still loading when the reader asks for the new messages', async () => {
    const { promise: listHeld, resolve: releaseList } = Promise.withResolvers<undefined>();
    const { promise: held, resolve: answer } = Promise.withResolvers<undefined>();
    // Not a full live page: the next message is added to it, and it does not become history.
    const { channel, window } = await serveChannel({
      count: 20,
      lastReadSeq: 2,
      liveFrom: 11,
      listHeld,
    });
    window.status = 200;
    window.held = held;
    const view = await openAtEnd(channel.id);
    try {
      releaseList(undefined);
      await waitFor(() => {
        expect(window.requests).toBe(1);
      });
      fireEvent.wheel(view.feed, { deltaY: -400 });
      view.scrollTo(300);
      view.arrive(21);
      const pill = await screen.findByRole('button', { name: '1 new message' });
      const status = screen.getByRole('status', { name: 'Message feed status' });
      expect(status).toHaveTextContent('Loading messages');

      await userEvent.setup().click(pill);
      expect(view.feed.scrollTop).toBe(700);
      expect(status).toBeEmptyDOMElement();

      // The window answers after all: the reader stays with the newest messages.
      answer(undefined);
      await waitFor(() => {
        expect(view.queryClient.isFetching()).toBe(0);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(screen.getByText('foreign 21')).toBeInTheDocument();
      expect(screen.queryByText('foreign 3')).not.toBeInTheDocument();
      expect(screen.getByRole('log', { name: 'Channel messages' })).toBe(view.feed);
      expect(view.feed.scrollTop).toBe(700);
    } finally {
      view.restore();
    }
  });

  it('does not show the newest messages first when a channel opens in a window', async () => {
    const { channel } = await serveChannel({ count: 100, lastReadSeq: 20, liveFrom: 51 });
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('log', { name: 'Channel messages' })).not.toBeInTheDocument();
  });
});

describe('ChannelMessages with a pull request message (UL-332)', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace();
    await postProject();
  });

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

  /** A feed of 20 rows whose last one is signed by the signed-in stand-in; read to the end. */
  async function openWithStandIn({ lastReadSeq = 20, ownSeq = 0, former = false } = {}) {
    const me = (await (await fetch('http://api.example.invalid/api/auth/me')).json()) as {
      id: string;
    };
    const { channel, rows } = await serveChannel({ count: 20, lastReadSeq });
    // `former`: as the server sends it once the notifications go elsewhere, the mark alone (UL-1137).
    const card = {
      ...rows[19]!,
      authorId: me.id,
      isPullRequest: true,
      ...(!former && { pullRequest }),
    };
    rows[19] = card;
    const own = rows[ownSeq - 1];
    if (own) own.authorId = me.id;
    let now = 1_000_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const viewport = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const { queryClient } = renderWithApi(
      <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
        <ChannelMessages workspaceSlug={SLUG} channelId={channel.id} channelProjectKey={KEY} />
      </VirtuosoMockContext>,
      { queryClient: createQueryClient({ retry: false }) },
    );
    const feed = await screen.findByRole('log', { name: 'Channel messages' });
    await (former
      ? screen.findByText('foreign 20')
      : screen.findByRole('link', { name: pullRequest.title }));
    feed.scrollTop = 700;
    fireEvent.scroll(feed);
    now += 1_000;
    return {
      channel,
      card,
      me,
      feed,
      queryClient,
      restore: () => {
        for (const spy of [clock, viewport, height]) spy.mockRestore();
      },
    };
  }

  it('replaces the card in place on message:updated and holds the scroll position', async () => {
    const view = await openWithStandIn();
    try {
      view.feed.scrollTop = 660;
      fireEvent.wheel(view.feed, { deltaY: -40 });
      fireEvent.scroll(view.feed);
      act(() => {
        applyMessageUpdatedEvent(view.queryClient, view.channel.id, {
          message: {
            ...view.card,
            version: 2,
            pullRequest: { ...pullRequest, state: 'MERGED', ciState: 'SUCCESS' },
          },
        });
      });

      expect(await screen.findByText('Merged')).toBeInTheDocument();
      expect(screen.getByText('Checks passed')).toBeInTheDocument();
      expect(screen.getAllByTestId('pull-request-card')).toHaveLength(1);
      expect(view.feed.scrollTop).toBe(660);
    } finally {
      view.restore();
    }
  });

  it('does not pull the stand-in from old history when a pull request message arrives', async () => {
    const view = await openWithStandIn();
    try {
      view.feed.scrollTop = 200;
      fireEvent.wheel(view.feed, { deltaY: -500 });
      fireEvent.scroll(view.feed);
      act(() => {
        const arrived = { ...message(21, view.channel.id), authorId: view.me.id, pullRequest };
        applyMessageNewEvent(view.queryClient, view.channel.id, { message: arrived }, view.me.id);
      });

      expect(await screen.findByRole('button', { name: /new message/ })).toBeInTheDocument();
      expect(view.feed.scrollTop).toBe(200);
    } finally {
      view.restore();
    }
  });

  it('does not follow one deleted while the stand-in was away, and counts it as new (UL-1137)', async () => {
    const view = await openWithStandIn();
    try {
      view.feed.scrollTop = 200;
      fireEvent.wheel(view.feed, { deltaY: -500 });
      fireEvent.scroll(view.feed);
      act(() => {
        const arrived = {
          ...message(21, view.channel.id),
          authorId: view.me.id,
          body: '',
          deletedAt: '2026-12-10T10:00:00.000Z',
          isPullRequest: true,
        };
        applyMessageNewEvent(view.queryClient, view.channel.id, { message: arrived }, view.me.id);
      });

      expect(await screen.findByRole('button', { name: /1 new message/ })).toBeInTheDocument();
      expect(view.feed.scrollTop).toBe(200);
    } finally {
      view.restore();
    }
  });

  it('is new to the stand-in: the line stands above it, and it is not read unseen (UL-1044)', async () => {
    const marks: unknown[] = [];
    server.use(
      http.post('*/api/channels/:channelId/read', async ({ request, params }) => {
        marks.push(await request.json());
        return HttpResponse.json({
          channelId: params.channelId,
          lastReadSeq: '19',
          unreadCount: 1,
          mentionCount: 0,
        });
      }),
    );
    // Unread from 19 on, which the stand-in wrote; 20 is the pull request.
    const view = await openWithStandIn({ lastReadSeq: 18, ownSeq: 19 });
    try {
      const line = screen.getByText('New');
      const follows = Node.DOCUMENT_POSITION_FOLLOWING;
      expect(screen.getByText('foreign 19').compareDocumentPosition(line)).toBe(follows);
      expect(line.compareDocumentPosition(screen.getByTestId('pull-request-card'))).toBe(follows);
      // Their own message needs no look. jsdom has no IntersectionObserver, so nothing was looked at.
      await waitFor(() => {
        expect(marks).toEqual([{ seq: '19' }]);
      });
      // The next mark could go out after this pause.
      await new Promise((resolve) => setTimeout(resolve, MARK_READ_DELAY_MS + 300));
      expect(marks).toEqual([{ seq: '19' }]);
    } finally {
      view.restore();
    }
  });

  it.each([
    ['a card', false],
    ['one in a former notification channel (UL-1137)', true],
  ])('offers the stand-in no Edit on %s, and keeps Delete', async (_, former) => {
    const view = await openWithStandIn({ former });
    try {
      // jsdom has no scrollIntoView, which a focus inside the feed ends in.
      (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= vi.fn();
      const user = userEvent.setup();
      const row = (
        former ? screen.getByText('foreign 20') : screen.getByTestId('pull-request-card')
      ).closest('article')!;
      await user.click(await within(row).findByRole('button', { name: 'Message actions' }));

      expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument();
    } finally {
      view.restore();
    }
  });
});
