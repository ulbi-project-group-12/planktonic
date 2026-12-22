import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Ref } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { applyMessageNewEvent, returnToLatestMessages } from '../model/messages';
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
  ChannelUnreadAbove: ({ onGo }: { onGo: () => void }) => (
    <button type="button" onClick={onGo}>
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

/** A channel of 40 foreign messages, whose live page starts at `liveFrom`. */
async function serveChannel({ lastReadSeq = 40, liveFrom = 1 } = {}) {
  const url = `${API}/${SLUG}/projects/${KEY}/channels`;
  const { id } = await post<{ id: string }>(url, { name: `link-${uuidv7()}` });
  const entry = ((await (await fetch(url)).json()) as { id: string }[]).find(
    (item) => item.id === id,
  );
  const all = Array.from({ length: 40 }, (_, index) => message(index + 1, id));
  const asked = { around: [] as string[], before: [] as string[] };
  server.use(
    http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, () =>
      HttpResponse.json([
        {
          ...entry,
          lastReadSeq: String(lastReadSeq),
          unreadCount: 40 - lastReadSeq,
          mentionCount: 0,
        },
      ]),
    ),
    http.get(`*/api/channels/${id}/messages`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const around = params.get('aroundSeq');
      const before = params.get('beforeSeq');
      if (around !== null) {
        asked.around.push(around);
        return HttpResponse.json({
          messages: all.slice(0, 10),
          hasMore: false,
          hasMoreAfter: true,
        });
      }
      if (before !== null) asked.before.push(before);
      if (before !== null || params.get('afterSeq') !== null) {
        return HttpResponse.json({ messages: [], hasMore: false });
      }
      return HttpResponse.json({ messages: all.slice(liveFrom - 1), hasMore: liveFrom > 1 });
    }),
  );
  return { channelId: id, asked };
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
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const open = (channelId: string, target?: number) => {
    const view = renderWithApi(subject(channelId, target), {
      queryClient: createQueryClient({ retry: false }),
    });
    return {
      go: (to?: number, sendCount?: number) => {
        view.rerender(subject(channelId, to, sendCount));
      },
      reset: () => {
        act(() => {
          returnToLatestMessages(view.queryClient, channelId);
        });
      },
      arrive: () => {
        act(() => {
          const arrived = message(41, channelId);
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
});
