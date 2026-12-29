import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Ref } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, getChannelListQueryKey, sessionStore } from '@/shared/api';
import { applyChannelMessage, applyChannelRead, findChannelUnread } from '@/entities/channel';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { addPendingChannelSend } from '../model/composer-drafts';
import { applyMessageNewEvent, messagesQueryKey } from '../model/messages';
import { createStore } from 'zustand';
import type { JumpRequest } from '../model/feed-target';
import { ChannelMessages } from './channel-messages';
import { ChannelUnreadAbove } from './channel-unread-above';

// Every render of the feed calls this hook once: lets a test count them.
const { feedRenders } = vi.hoisted(() => ({ feedRenders: { count: 0 } }));
vi.mock('../model/unread-window', async (importOriginal) => {
  const original = await importOriginal<typeof import('../model/unread-window')>();
  return {
    ...original,
    useUnreadWindowTarget: (...args: Parameters<typeof original.useUnreadWindowTarget>) => {
      feedRenders.count += 1;
      return original.useUnreadWindowTarget(...args);
    },
  };
});

// In its mock context the list scrolls only in its own state: `scrollToIndex` moves the element as
// well, at once and no further than its end, as it does in a browser.
vi.mock('react-virtuoso', async (importOriginal) => {
  const original = await importOriginal<typeof import('react-virtuoso')>();
  const { createElement, useImperativeHandle, useRef } = await import('react');
  const Virtuoso = ({
    ref,
    ...props
  }: VirtuosoProps<unknown, unknown> & { ref?: Ref<VirtuosoHandle> }) => {
    const innerRef = useRef<VirtuosoHandle>(null);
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
          list.scrollTop = location.index === 'LAST' ? end : Math.min(end, location.index * 50);
        },
      };
    });
    return createElement(original.Virtuoso, { ...props, ref: innerRef });
  };
  return { ...original, Virtuoso };
});

// jsdom does not implement scrollIntoView; the feed's focus handler calls it.
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
// Nor scrollBy, which takes the feed back to its end.
(Element.prototype as { scrollBy?: (options: ScrollToOptions) => void }).scrollBy ??= function (
  this: Element,
  { top = 0 },
) {
  this.scrollTop += top;
};

// Nor scrollTo, the scroll a list opens with.
(Element.prototype as { scrollTo?: (options: ScrollToOptions) => void }).scrollTo ??= function (
  this: Element,
  { top = 0 },
) {
  this.scrollTop = top;
};

const SLUG = 'unread-above';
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
    body: JSON.stringify({ name: 'Unread Above', slug: SLUG }),
  });
  // The mock store persists across this file's tests; an existing workspace is fine.
}

async function postProject() {
  await fetch(`http://api.example.invalid/api/workspaces/${SLUG}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Web Project', key: KEY }),
  });
  // The mock store persists across this file's tests; an existing project is fine.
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

/** jsdom has no layout: the feed is 300 px tall and only the row of `visible` intersects it. */
function layOutFeed(visible = { seq: 20 }) {
  const original = Element.prototype.getBoundingClientRect;
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    if (this instanceof HTMLElement && this.dataset.virtuosoScroller !== undefined) {
      return DOMRect.fromRect({ x: 0, y: 0, width: 500, height: 300 });
    }
    if (!(this instanceof HTMLElement) || this.dataset.messageSeq === undefined) {
      return original.call(this);
    }
    const top = Number(this.dataset.messageSeq) === visible.seq ? 100 : -120;
    return DOMRect.fromRect({ x: 0, y: top, width: 500, height: 60 });
  });
}

/** A stand-in for the browser's observers: the test says which rows are on screen. */
function stubIntersections() {
  const observers = new Set<{ report: (isVisible: (seq: number) => boolean) => void }>();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly rows = new Set<Element>();
      private readonly callback: (entries: unknown[]) => void;
      constructor(callback: (entries: unknown[]) => void) {
        this.callback = callback;
        observers.add(this);
      }
      observe(row: Element) {
        this.rows.add(row);
      }
      unobserve(row: Element) {
        this.rows.delete(row);
      }
      disconnect() {
        observers.delete(this);
      }
      report(isVisible: (seq: number) => boolean) {
        this.callback(
          [...this.rows].map((target) => {
            const shown = isVisible(Number((target as HTMLElement).dataset.messageSeq));
            return {
              target,
              isIntersecting: shown,
              intersectionRatio: shown ? 1 : 0,
              intersectionRect: { height: shown ? 60 : 0 },
              rootBounds: { height: 300 },
            };
          }),
        );
      }
    },
  );
  return observers;
}

/** Whether the reader is at this tab. */
function controlTab() {
  let active = true;
  const hidden = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockImplementation(() => (active ? 'visible' : 'hidden'));
  const focus = vi.spyOn(document, 'hasFocus').mockImplementation(() => active);
  const setActive = (next: boolean) => {
    active = next;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  return {
    setActive,
    restore: () => {
      hidden.mockRestore();
      focus.mockRestore();
    },
  };
}

describe('ChannelMessages unread-above bar', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace();
    await postProject();
  });

  async function serveUnreadChannel({ lastReadSeq = 0, loadedFrom = 1 } = {}) {
    const channel = await postChannel(`unread-${uuidv7()}`);
    const messages = Array.from({ length: 20 }, (_, index) => message(index + 1, channel.id));
    const listResponse = await fetch(
      `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    );
    const channels = (await listResponse.json()) as Record<string, unknown>[];
    const entry = channels.find((item) => item.id === channel.id);
    if (!entry) throw new Error('channel missing from the mock list');
    const aroundRequests: string[] = [];
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, () =>
        HttpResponse.json([
          {
            ...entry,
            lastReadSeq: String(lastReadSeq),
            unreadCount: 20 - lastReadSeq,
            mentionCount: 0,
          },
        ]),
      ),
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        const aroundSeq = params.get('aroundSeq');
        if (aroundSeq !== null) aroundRequests.push(aroundSeq);
        if (params.get('afterSeq') !== null || params.get('beforeSeq') !== null) {
          return HttpResponse.json({ messages: [], hasMore: false });
        }
        // The live page may start later than the history does; a window holds its beginning.
        return aroundSeq === null
          ? HttpResponse.json({ messages: messages.slice(loadedFrom - 1), hasMore: loadedFrom > 1 })
          : HttpResponse.json({
              messages: messages.slice(0, 10),
              hasMore: false,
              hasMoreAfter: true,
            });
      }),
    );
    return { channel, aroundRequests };
  }

  const subject = (
    channelId: string,
    jumpToSeq: string | null = null,
    jumpRequest: JumpRequest | null = null,
    sendCount = 0,
    targetMessageId?: string,
  ) => (
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelMessages
        workspaceSlug={SLUG}
        channelId={channelId}
        channelProjectKey={KEY}
        jumpToSeq={jumpToSeq}
        jumpRequest={jumpRequest}
        sendCount={sendCount}
        targetMessageId={targetMessageId}
      />
    </VirtuosoMockContext>
  );

  it('shows how much foreign unread is above the viewport and marks the channel read explicitly', async () => {
    const { channel } = await serveUnreadChannel();
    const marked: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        const body = (await request.json()) as { seq: string };
        marked.push(body.seq);
        return HttpResponse.json({
          channelId: channel.id,
          lastReadSeq: body.seq,
          unreadCount: 0,
          mentionCount: 0,
        });
      }),
    );
    const rect = layOutFeed();
    try {
      const user = userEvent.setup();
      renderWithApi(subject(channel.id));

      expect(await screen.findByText('19 unread messages above')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Mark all read' }));

      await waitFor(() => {
        expect(marked).toEqual(['20']);
      });
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
      const feed = screen.getByRole('log', { name: 'Channel messages' });
      expect(feed).toHaveFocus();
    } finally {
      rect.mockRestore();
    }
  });

  it('goes to a first unread message of the live feed without a window, and focuses its row', async () => {
    const { channel, aroundRequests } = await serveUnreadChannel();
    const rect = layOutFeed();
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(subject(channel.id));

      await screen.findByText('19 unread messages above');
      await user.click(screen.getByRole('button', { name: 'Go to first unread' }));

      const first = await screen.findByText('foreign 1');
      const row = first.closest('article');
      expect(row).toHaveAttribute('data-message-seq', '1');
      await waitFor(() => {
        expect(row).toHaveFocus();
      });
      // The explicit jump did not mark anything: the channel still has the server's twenty.
      expect(findChannelUnread(queryClient, channel.id, SLUG)).toMatchObject({
        lastReadSeq: '0',
        unreadCount: 20,
      });
      expect(aroundRequests).toEqual([]);
    } finally {
      rect.mockRestore();
    }
  });

  it('opens a window for a first unread message that is not loaded, and focuses its row', async () => {
    const { channel, aroundRequests } = await serveUnreadChannel({ loadedFrom: 15 });
    const visible = { seq: 20 };
    const rect = layOutFeed(visible);
    // Taller than the viewport: without it the window would be at its end from the start.
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const client = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
    try {
      const user = userEvent.setup();
      renderWithApi(subject(channel.id));
      // The channel opens in that window already; the reader leaves it for the newest messages.
      await user.click(await screen.findByRole('button', { name: 'Back to latest messages' }));
      expect(await screen.findByText('19 unread messages above')).toBeInTheDocument();
      aroundRequests.length = 0;

      visible.seq = 1;
      await user.click(screen.getByRole('button', { name: 'Go to first unread' }));
      const row = (await screen.findByText('foreign 1')).closest('article');
      await waitFor(() => {
        expect(row).toHaveFocus();
      });
      expect(aroundRequests).toEqual(['1']);
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
    } finally {
      height.mockRestore();
      client.mockRestore();
      rect.mockRestore();
    }
  });

  it.each([
    ['opens on the first unread message although an earlier visit left it in the cache', ''],
    ['stays at the end for a message sent before that is decided', 'send'],
    ['opens there too when the network goes away during the refresh', 'offline'],
    ['stays at the end for a message sent after the refresh failed', 'failure'],
    ['opens there too when an edit comes right after the refresh failed', 'edit'],
  ])('%s (UL-808)', async (_name, trouble) => {
    const sends = trouble === 'send' || trouble === 'failure';
    let refuse = 0;
    const channel = await postChannel(`outgrown-${uuidv7()}`);
    const all = Array.from({ length: 160 }, (_, index) => message(index + 1, channel.id));
    let newest = 60;
    let held = Promise.resolve();
    const aroundRequests: string[] = [];
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, () =>
        HttpResponse.json([
          {
            id: channel.id,
            name: 'outgrown',
            description: '',
            type: 'PUBLIC',
            archivedAt: null,
            lastReadSeq: '55',
            unreadCount: newest - 55,
            mentionCount: 0,
          },
        ]),
      ),
      http.get(`*/api/channels/${channel.id}/messages`, async ({ request }) => {
        await held;
        if (refuse > 0) {
          return HttpResponse.json({ statusCode: refuse, message: 'no' }, { status: refuse });
        }
        const params = new URL(request.url).searchParams;
        const limit = Number(params.get('limit'));
        const rows = all.slice(0, newest);
        const around = params.get('aroundSeq');
        if (around !== null) {
          aroundRequests.push(around);
          const start = Number(around) - 1 - limit / 2;
          return HttpResponse.json({
            messages: rows.slice(start, start + limit),
            hasMore: true,
            hasMoreAfter: true,
          });
        }
        const after = params.get('afterSeq');
        if (after !== null) {
          const next = rows.slice(Number(after));
          return HttpResponse.json({
            messages: next.slice(0, limit),
            hasMore: next.length > limit,
          });
        }
        return HttpResponse.json({ messages: rows.slice(-limit), hasMore: true });
      }),
    );
    // With the retries of the app: the network can go away before one.
    const first = renderWithApi(subject(channel.id), { queryClient: createQueryClient() });
    await screen.findByRole('log', { name: 'Channel messages' });
    expect(aroundRequests).toEqual([]);
    first.unmount();

    // A hundred messages arrive while another page is open; the sidebar counts them.
    newest = 160;
    await first.queryClient.invalidateQueries({
      queryKey: getChannelListQueryKey(SLUG, KEY),
      refetchType: 'all',
    });
    let release: () => void = () => undefined;
    held = new Promise((resolve) => {
      release = resolve;
    });
    const { rerender } = renderWithApi(subject(channel.id), { queryClient: first.queryClient });
    await screen.findByRole('log', { name: 'Channel messages' });
    const feed = () => first.queryClient.getQueryState(messagesQueryKey(channel.id));
    if (trouble === 'offline' || trouble === 'failure' || trouble === 'edit') {
      await waitFor(() => {
        expect(feed()?.fetchStatus).toBe('fetching');
      });
      if (trouble === 'edit') {
        const stop = first.queryClient.getQueryCache().subscribe((event) => {
          if (event.type !== 'updated' || event.action.type !== 'error') return;
          stop();
          // Before React has seen the error: the cache says `success` again.
          first.queryClient.setQueryData(messagesQueryKey(channel.id), (data: object) => ({
            ...data,
          }));
        });
      }
      refuse = trouble === 'offline' ? 503 : 429;
      if (trouble === 'offline') onlineManager.setOnline(false);
      release();
      await waitFor(
        () => {
          expect(feed()).toMatchObject(
            trouble === 'offline'
              ? { fetchStatus: 'paused' }
              : { status: trouble === 'edit' ? 'success' : 'error', fetchFailureCount: 1 },
          );
        },
        { timeout: 5_000 },
      );
      expect(aroundRequests).toEqual([]);
      refuse = 0;
      act(() => {
        onlineManager.setOnline(true);
      });
    }
    if (sends) rerender(subject(channel.id, null, null, 1));
    release();
    if (trouble === 'failure' || trouble === 'edit') {
      void first.queryClient.invalidateQueries({ queryKey: messagesQueryKey(channel.id) });
    }
    if (sends) {
      await waitFor(() => {
        expect(feed()).toMatchObject({ fetchStatus: 'idle', status: 'success' });
      });
      expect(await screen.findByText('foreign 160')).toBeInTheDocument();
      expect(aroundRequests).toEqual([]);
      return;
    }
    // The cached feed holds the row too: the window comes first.
    expect(
      await screen.findByRole('button', { name: 'Back to latest messages' }),
    ).toBeInTheDocument();
    expect(await screen.findByText('foreign 56')).toBeInTheDocument();
    expect(aroundRequests).toEqual(['56']);
  });

  it('leaves a jump window for the live feed when the first unread message is loaded there', async () => {
    const { channel, aroundRequests } = await serveUnreadChannel();
    const visible = { seq: 3 };
    const rect = layOutFeed(visible);
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const client = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
    try {
      const user = userEvent.setup();
      renderWithApi(subject(channel.id, '3'));
      await screen.findByRole('button', { name: 'Back to latest messages' });
      await screen.findByText('2 unread messages above');

      visible.seq = 1;
      await user.click(screen.getByRole('button', { name: 'Go to first unread' }));
      await waitFor(() => {
        expect(screen.getByText('foreign 1').closest('article')).toHaveFocus();
      });
      expect(
        screen.queryByRole('button', { name: 'Back to latest messages' }),
      ).not.toBeInTheDocument();
      expect(aroundRequests).toEqual(['3']);
    } finally {
      height.mockRestore();
      client.mockRestore();
      rect.mockRestore();
    }
  });

  it('keeps a reader at the end there when the feed loses height, and only them', async () => {
    const resized = new Set<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
        }
        observe(element: Element) {
          if (element.getAttribute('role') === 'log') resized.add(this.callback);
        }
        unobserve() {
          resized.delete(this.callback);
        }
        disconnect() {
          resized.delete(this.callback);
        }
      },
    );
    const { channel } = await serveUnreadChannel();
    const rect = layOutFeed();
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    const shrinkTo = (value: number) => {
      client.mockReturnValue(value);
      act(() => {
        for (const callback of resized) callback();
      });
    };
    try {
      renderWithApi(subject(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      feed.scrollTop = 700;
      fireEvent.scroll(feed);
      // The bar took 54 px: no scroll event tells the feed about it.
      shrinkTo(246);
      expect(feed.scrollTop).toBe(754);

      fireEvent.wheel(feed);
      feed.scrollTop = 300;
      fireEvent.scroll(feed);
      shrinkTo(200);
      expect(feed.scrollTop).toBe(300);
    } finally {
      height.mockRestore();
      client.mockRestore();
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  describe('at the end of the feed', () => {
    const DOWN = { deltaY: 400 };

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

    /** A feed of 1000 px in a 300 px viewport, read to its end, with a clock the test moves. */
    async function openAtEnd() {
      const { channel } = await serveUnreadChannel({ lastReadSeq: 20 });
      let now = 1_000_000;
      const spies = [
        layOutFeed(),
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300),
        vi.spyOn(performance, 'now').mockImplementation(() => now),
      ];
      const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
      const { queryClient, rerender } = renderWithApi(subject(channel.id));
      const feed = await screen.findByRole('log', { name: 'Channel messages' });
      await screen.findByText('foreign 20');
      const scrollTo = (top: number) => {
        feed.scrollTop = top;
        fireEvent.scroll(feed);
      };
      scrollTo(700);
      now += 1_000;
      return {
        feed,
        scrollTo,
        wait: (ms: number) => {
          now += ms;
        },
        growTo: (value: number) => {
          height.mockReturnValue(value);
        },
        arrive: (seq: number) => {
          act(() => {
            const arrived = message(seq, channel.id);
            applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
          });
        },
        jumpToPin: (seq: number) => {
          const request = {
            channelId: channel.id,
            messageId: message(seq, channel.id).id,
            nonce: 1,
          };
          rerender(subject(channel.id, null, request));
        },
        send: () => {
          const clientMsgId = uuidv7();
          const row = { clientMsgId, body: 'own', createdAt: now, status: 'pending' as const };
          act(() => {
            addPendingChannelSend(channel.id, row);
          });
          rerender(subject(channel.id, null, null, 1));
        },
        openLinkTo: (seq: number) => {
          rerender(subject(channel.id, null, null, 0, message(seq, channel.id).id));
        },
        pill: () => screen.queryByRole('button', { name: /new message/ }),
        restore: () => {
          for (const spy of [...spies, height]) spy.mockRestore();
        },
      };
    }

    it('follows messages in a burst until the reader scrolls up', async () => {
      const view = await openAtEnd();
      try {
        view.arrive(21);
        await screen.findByText('foreign 21');
        // The scroll event of one message comes when the next one is already laid out below.
        view.growTo(1062);
        view.scrollTo(700);
        expect(view.feed.scrollTop).toBe(762);
        expect(view.pill()).not.toBeInTheDocument();

        // The reader scrolls up while the next one is being laid out.
        fireEvent.wheel(view.feed);
        view.growTo(1124);
        view.scrollTo(500);
        view.arrive(22);
        await waitFor(() => {
          expect(view.pill()).toBeInTheDocument();
        });
        expect(view.feed.scrollTop).toBe(500);
      } finally {
        view.restore();
      }
    });

    it('takes the reader to their own message right after they went up to read', async () => {
      const view = await openAtEnd();
      try {
        fireEvent.keyDown(view.feed, { key: 'Home' });
        view.scrollTo(0);
        view.wait(100);
        view.send();
        // The list first scrolls by the sizes it knew before the new row.
        view.growTo(1062);
        view.scrollTo(700);
        expect(view.feed.scrollTop).toBe(762);
        // The animation of the Home key stops the next one just short of the end.
        view.scrollTo(750);
        expect(view.feed.scrollTop).toBe(762);

        // So does a fling, for as long as it goes on.
        for (const top of [752, 754, 756]) {
          view.wait(250);
          view.scrollTo(top);
          expect(view.feed.scrollTop).toBe(762);
        }

        // From here on a scroll of the reader's is theirs again.
        fireEvent.wheel(view.feed);
        view.scrollTo(500);
        expect(view.feed.scrollTop).toBe(500);
      } finally {
        view.restore();
      }
    });

    it('finishes following an arrival although the reader has just touched the feed', async () => {
      const view = await openAtEnd();
      const frames = holdFrames();
      try {
        // The middle button; a click is no scroll.
        fireEvent.pointerDown(view.feed, { button: 1 });
        view.wait(800);
        view.growTo(1062);
        view.arrive(21);
        await screen.findByText('foreign 21');
        // The first step falls short, and the press could still explain it: the second one corrects it.
        view.scrollTo(700);
        expect(view.feed.scrollTop).toBe(700);
        frames.run();
        view.wait(250);
        view.scrollTo(700);
        expect(view.feed.scrollTop).toBe(762);
      } finally {
        frames.restore();
        view.restore();
      }
    });

    it('does not finish following an arrival after a pin was chosen', async () => {
      const view = await openAtEnd();
      const frames = holdFrames();
      try {
        view.growTo(1062);
        view.arrive(21);
        await screen.findByText('foreign 21');
        view.jumpToPin(8);
        view.scrollTo(400);
        frames.run();
        expect(view.feed.scrollTop).toBe(400);
      } finally {
        frames.restore();
        view.restore();
      }
    });

    it.each([
      ['with the scrollbar', false, (feed: HTMLElement) => fireEvent.pointerDown(feed)],
      ['with the wheel in a burst', true, (feed: HTMLElement) => fireEvent.wheel(feed, DOWN)],
      ['with End in a burst', true, (feed: HTMLElement) => fireEvent.keyDown(feed, { key: 'End' })],
      [
        'with a finger in a burst',
        true,
        (feed: HTMLElement) => {
          fireEvent.touchStart(feed, {
            touches: [{ clientY: 400 }],
            targetTouches: [{ clientY: 400 }],
          });
          fireEvent.touchMove(feed, {
            touches: [{ clientY: 100 }],
            targetTouches: [{ clientY: 100 }],
          });
        },
      ],
    ])('follows right after the reader came back down %s', async (_way, burst, goDown) => {
      const view = await openAtEnd();
      try {
        if (burst) {
          view.arrive(21);
          await screen.findByText('foreign 21');
        }
        fireEvent.wheel(view.feed, { deltaY: -400 });
        view.scrollTo(300);
        goDown(view.feed);
        view.scrollTo(700);
        fireEvent.pointerUp(view.feed);
        fireEvent.touchEnd(view.feed);
        view.arrive(22);
        await screen.findByText('foreign 22');
        view.growTo(1062);
        view.scrollTo(700);
        expect(view.feed.scrollTop).toBe(762);
        expect(view.pill()).not.toBeInTheDocument();
      } finally {
        view.restore();
      }
    });

    it('lets a drag that began in a burst leave the end', async () => {
      const view = await openAtEnd();
      try {
        view.arrive(21);
        await screen.findByText('foreign 21');
        // The press on the scrollbar; the list falls short of its end and corrects itself.
        fireEvent.pointerDown(view.feed);
        view.growTo(1062);
        view.scrollTo(700);
        view.scrollTo(762);
        // The drag itself sends no input events.
        view.scrollTo(500);
        expect(view.feed.scrollTop).toBe(500);
      } finally {
        view.restore();
      }
    });

    it('lets a slow drag of a finger leave the end while messages arrive', async () => {
      const view = await openAtEnd();
      try {
        fireEvent.touchStart(view.feed);
        view.wait(2_000);
        view.arrive(21);
        await waitFor(() => {
          expect(view.pill()).toBeInTheDocument();
        });
        fireEvent.touchMove(view.feed);
        view.scrollTo(500);
        expect(view.feed.scrollTop).toBe(500);
      } finally {
        view.restore();
      }
    });

    it('lets a scroll without any input leave the end a second after a message grew', async () => {
      const view = await openAtEnd();
      try {
        // An edit or a reaction: no scroll event tells the feed about it.
        view.growTo(1200);
        view.wait(1_000);
        view.scrollTo(400);
        expect(view.feed.scrollTop).toBe(400);
      } finally {
        view.restore();
      }
    });

    it.each(['a pin', 'a link'])('still follows after %s led to the last message', async (way) => {
      const view = await openAtEnd();
      try {
        // Past its opening: a link pressed during that mounts the list anew (UL-859).
        await act(async () => {
          for (let frame = 0; frame < 20; frame += 1) await new Promise(requestAnimationFrame);
        });
        if (way === 'a pin') view.jumpToPin(20);
        else view.openLinkTo(20);
        // The feed was at its end already: nothing scrolls, so no event says where it stands.
        await waitFor(() => {
          expect(document.querySelector('[data-message-seq="20"]')).toBeInTheDocument();
        });
        await act(async () => {
          await new Promise(requestAnimationFrame);
        });
        view.growTo(1062);
        view.arrive(21);
        await screen.findByText('foreign 21');
        // Also when the list falls short of its end at first, right after the jump.
        view.scrollTo(700);
        expect(view.feed.scrollTop).toBe(762);
        expect(view.pill()).not.toBeInTheDocument();
      } finally {
        view.restore();
      }
    });

    it('stays at a pinned message chosen a second after a message grew', async () => {
      const view = await openAtEnd();
      try {
        view.growTo(1200);
        view.wait(1_000);
        view.jumpToPin(8);
        view.scrollTo(400);
        expect(view.feed.scrollTop).toBe(400);
      } finally {
        view.restore();
      }
    });

    it('stays at a pinned message chosen right after a message arrived', async () => {
      const view = await openAtEnd();
      try {
        view.arrive(21);
        await screen.findByText('foreign 21');
        view.jumpToPin(8);
        view.scrollTo(400);
        expect(view.feed.scrollTop).toBe(400);
        view.arrive(22);
        await waitFor(() => {
          expect(view.pill()).toBeInTheDocument();
        });
      } finally {
        view.restore();
      }
    });
  });

  it('does not take a reader who left a window above newer messages for one at the end', async () => {
    const { channel } = await serveUnreadChannel({ lastReadSeq: 20 });
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const around = new URL(request.url).searchParams.get('aroundSeq') !== null;
        const rows = Array.from({ length: around ? 10 : 20 }, (_, index) =>
          message(index + 1, channel.id),
        );
        return HttpResponse.json({
          messages: rows,
          hasMore: false,
          ...(around ? { hasMoreAfter: false } : {}),
        });
      }),
    );
    const { queryClient } = renderWithApi(subject(channel.id, '9'));
    // The window ends at 10 and hands over to the live feed there; 11..20 wait below.
    await waitFor(() => {
      expect(screen.getByRole('log', { name: 'Channel messages' })).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Back to latest messages' }),
      ).not.toBeInTheDocument();
    });
    // The list opens there, not at its end: rows measured taller do not take the feed to the end.
    const feed = screen.getByRole('log', { name: 'Channel messages' });
    const height = vi.spyOn(feed, 'scrollHeight', 'get').mockReturnValue(1000);
    const viewport = vi.spyOn(feed, 'clientHeight', 'get').mockReturnValue(300);
    feed.scrollTo({ top: 300 });
    height.mockReturnValue(1500);
    fireEvent.scroll(feed);
    expect(feed.scrollTop).toBe(300);
    height.mockRestore();
    viewport.mockRestore();
    act(() => {
      const arrived = message(21, channel.id);
      applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
    });
    expect(await screen.findByRole('button', { name: '1 new message' })).toBeInTheDocument();
  });

  it('goes to the first message this visit has not read, ahead of the server', async () => {
    const observers = stubIntersections();
    const tab = controlTab();
    const { channel } = await serveUnreadChannel({ lastReadSeq: 12 });
    let asked = false;
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async () => {
        asked = true;
        return new Promise<never>(() => undefined);
      }),
    );
    const visible = { seq: 13 };
    const rect = layOutFeed(visible);
    try {
      const user = userEvent.setup();
      renderWithApi(subject(channel.id));
      await screen.findByText('foreign 20');
      act(() => {
        for (const observer of observers) observer.report((seq) => seq === 13);
      });
      await waitFor(
        () => {
          expect(asked).toBe(true);
        },
        { timeout: 4_000 },
      );
      visible.seq = 17;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      await screen.findByText('3 unread messages above');
      await user.click(screen.getByRole('button', { name: 'Go to first unread' }));
      await waitFor(() => {
        expect(document.activeElement).toHaveAttribute('data-message-seq', '14');
      });
    } finally {
      rect.mockRestore();
      tab.restore();
      vi.unstubAllGlobals();
    }
  });

  it('does not render the feed again when only the first visible row changes', async () => {
    const { channel } = await serveUnreadChannel();
    const visible = { seq: 20 };
    const rect = layOutFeed(visible);
    try {
      renderWithApi(subject(channel.id));
      await screen.findByText('19 unread messages above');
      const feed = screen.getByRole('log', { name: 'Channel messages' });
      const before = feedRenders.count;
      visible.seq = 18;
      // The event only: Virtuoso's own reaction to a new offset is not what is measured.
      window.dispatchEvent(new Event('resize'));
      expect(await screen.findByText('17 unread messages above')).toBeInTheDocument();
      expect(feedRenders.count).toBe(before);
      expect(feed).toBeInTheDocument();
    } finally {
      rect.mockRestore();
    }
  });

  it('follows a read mark made on another device', async () => {
    const { channel } = await serveUnreadChannel();
    const rect = layOutFeed();
    try {
      const { queryClient } = renderWithApi(subject(channel.id));
      await screen.findByText('19 unread messages above');
      act(() => {
        applyChannelRead(queryClient, {
          channelId: channel.id,
          lastReadSeq: '15',
          unreadCount: 5,
          mentionCount: 0,
        });
      });
      expect(await screen.findByText('4 unread messages above')).toBeInTheDocument();
      act(() => {
        applyChannelRead(queryClient, {
          channelId: channel.id,
          lastReadSeq: '20',
          unreadCount: 0,
          mentionCount: 0,
        });
      });
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
    } finally {
      rect.mockRestore();
    }
  });

  it('marks up to the press, and up to the new press after a failure', async () => {
    const { channel } = await serveUnreadChannel();
    const visible = { seq: 20 };
    const rect = layOutFeed(visible);
    const marked: string[] = [];
    let arrive: () => void = () => undefined;
    let newest = 20;
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        if (new URL(request.url).searchParams.get('limit') !== '1') return undefined;
        // One message arrives while this answer is on its way.
        arrive();
        return HttpResponse.json({ messages: [message(newest, channel.id)], hasMore: true });
      }),
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        const { seq } = (await request.json()) as { seq: string };
        marked.push(seq);
        return marked.length === 1
          ? HttpResponse.json({}, { status: 500 })
          : HttpResponse.json({
              channelId: channel.id,
              lastReadSeq: seq,
              unreadCount: newest - Number(seq),
              mentionCount: 0,
            });
      }),
    );
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(subject(channel.id));
      arrive = () => {
        newest += 1;
        const arrived = message(newest, channel.id);
        act(() => {
          applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
          applyChannelMessage(queryClient, { channelId: channel.id, seq: arrived.seq });
        });
      };
      await user.click(await screen.findByRole('button', { name: 'Mark all read' }));
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(marked).toEqual(['20']);
      await screen.findByText('foreign 21');

      // 21 was there at the second press, 22 came after it.
      await user.click(retry);
      await waitFor(() => {
        expect(marked).toEqual(['20', '21']);
      });
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
      expect(findChannelUnread(queryClient, channel.id, SLUG)).toMatchObject({
        lastReadSeq: '21',
        unreadCount: 1,
      });

      // Further down, the one that came meanwhile is the only one above.
      arrive();
      await screen.findByText('foreign 23');
      visible.seq = 23;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(await screen.findByText('1 unread message above')).toBeInTheDocument();
    } finally {
      rect.mockRestore();
    }
  });

  it('does not take the end of a loaded history for the end of the channel', async () => {
    const { channel } = await serveUnreadChannel();
    const rect = layOutFeed({ seq: 12 });
    const marked: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        marked.push(((await request.json()) as { seq: string }).seq);
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    const scroller = document.createElement('div');
    scroller.dataset.virtuosoScroller = '';
    const row = document.createElement('div');
    row.dataset.messageSeq = '12';
    scroller.append(row);
    document.body.append(scroller);
    try {
      const user = userEvent.setup();
      const queryClient = createQueryClient({ retry: false });
      queryClient.setQueryData(getChannelListQueryKey(SLUG, KEY), [
        { id: channel.id, name: 'c', lastReadSeq: '0', unreadCount: 20, mentionCount: 0 },
      ]);
      renderWithApi(
        <ChannelUnreadAbove
          channelId={channel.id}
          scroller={scroller}
          unread={{ lastReadSeq: '0', unreadCount: 20, mentionCount: 0 }}
          messages={Array.from({ length: 12 }, (_, index) => message(index + 1, channel.id))}
          currentUserId={uuidv7()}
          liveReachesEnd={false}
          readThrough={createStore(() => null)}
          onGo={() => undefined}
        />,
        { queryClient },
      );
      await user.click(await screen.findByRole('button', { name: 'Mark all read' }));
      // As far as the count of the list goes, not only to the last loaded row.
      await waitFor(() => {
        expect(marked).toEqual(['20']);
      });
    } finally {
      scroller.remove();
      rect.mockRestore();
    }
  });

  it('shows unread messages above a stale count of zero, and has the count checked (UL-796)', () => {
    vi.useFakeTimers();
    const channelId = uuidv7();
    const rect = layOutFeed({ seq: 12 });
    const scroller = document.createElement('div');
    scroller.dataset.virtuosoScroller = '';
    const row = document.createElement('div');
    row.dataset.messageSeq = '12';
    scroller.append(row);
    document.body.append(scroller);
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey(SLUG, KEY);
    queryClient.setQueryData(listKey, [
      { id: channelId, name: 'c', lastReadSeq: '0', unreadCount: 0, mentionCount: 0 },
    ]);
    const bar = (
      <ChannelUnreadAbove
        channelId={channelId}
        scroller={scroller}
        unread={{ lastReadSeq: '0', unreadCount: 0, mentionCount: 0 }}
        messages={Array.from({ length: 12 }, (_, index) => message(index + 1, channelId))}
        currentUserId={uuidv7()}
        liveReachesEnd
        readThrough={createStore(() => null)}
        onGo={() => undefined}
      />
    );
    try {
      renderWithApi(bar, { queryClient });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.getByText('11 unread messages above')).toBeInTheDocument();
      // A row may only be a moment ahead of its event.
      expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
    } finally {
      scroller.remove();
      rect.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps the focus and calls nothing read when an older api sends no count (UL-796)', async () => {
    const channelId = uuidv7();
    server.use(
      http.get(`*/api/channels/${channelId}/messages`, () =>
        HttpResponse.json({ messages: [message(20, channelId)], hasMore: true }),
      ),
      http.post(`*/api/channels/${channelId}/read`, () =>
        HttpResponse.json({ channelId, lastReadSeq: '20' }),
      ),
    );
    const rect = layOutFeed({ seq: 12 });
    const scroller = document.createElement('div');
    scroller.dataset.virtuosoScroller = '';
    scroller.tabIndex = -1;
    const row = document.createElement('div');
    row.dataset.messageSeq = '12';
    scroller.append(row);
    document.body.append(scroller);
    try {
      const user = userEvent.setup();
      renderWithApi(
        <ChannelUnreadAbove
          channelId={channelId}
          scroller={scroller}
          unread={{ lastReadSeq: '0', unreadCount: 20, mentionCount: 0 }}
          messages={Array.from({ length: 20 }, (_, index) => message(index + 1, channelId))}
          currentUserId={uuidv7()}
          liveReachesEnd
          readThrough={createStore(() => null)}
          onGo={() => undefined}
        />,
      );
      await user.click(await screen.findByRole('button', { name: 'Mark all read' }));
      expect(await screen.findByText('Marked as read.')).toBeInTheDocument();
      expect(screen.queryByText('Channel marked as read.')).not.toBeInTheDocument();
      expect(scroller).not.toHaveFocus();
    } finally {
      scroller.remove();
      rect.mockRestore();
    }
  });

  it('keeps the bar and its focus while something is left, and does not call the channel marked', async () => {
    const { channel } = await serveUnreadChannel();
    const visible = { seq: 20 };
    const rect = layOutFeed(visible);
    const marked: string[] = [];
    server.use(
      // The newest page never comes: the channel stays open at the message it was opened on.
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        if (params.get('limit') === '1') {
          return HttpResponse.json({ messages: [message(41, channel.id)], hasMore: true });
        }
        if (params.get('aroundSeq') === null) return HttpResponse.json({}, { status: 400 });
        return HttpResponse.json({
          messages: Array.from({ length: 11 }, (_, index) => message(index + 15, channel.id)),
          hasMore: true,
          hasMoreAfter: true,
        });
      }),
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        const { seq } = (await request.json()) as { seq: string };
        marked.push(seq);
        // An api with the own messages 26..40 left out of every count.
        return HttpResponse.json({
          channelId: channel.id,
          lastReadSeq: seq,
          unreadCount: seq === '41' ? 0 : 1,
          mentionCount: 0,
        });
      }),
    );
    try {
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(subject(channel.id, '20'));
      const markAll = await screen.findByRole('button', { name: 'Mark all read' });
      await user.click(markAll);
      // The window proves 25, the count only 20; 41 was not known at the press.
      await waitFor(() => {
        expect(marked).toEqual(['25']);
      });
      expect(
        await screen.findByText('Marked as read. Newer messages are still unread.'),
      ).toBeInTheDocument();
      expect(screen.queryByText('Channel marked as read.')).not.toBeInTheDocument();
      expect(findChannelUnread(queryClient, channel.id, SLUG)).toMatchObject({
        lastReadSeq: '25',
        unreadCount: 1,
      });
      // The bar has nothing above left to show; the focus of its button went to the feed.
      await waitFor(() => {
        expect(screen.getByRole('log')).toHaveFocus();
      });
    } finally {
      rect.mockRestore();
    }
  });

  it('does not carry a failed mark over to the next time the bar shows', async () => {
    const { channel } = await serveUnreadChannel();
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, () => HttpResponse.json({}, { status: 500 })),
    );
    const visible = { seq: 20 };
    const rect = layOutFeed(visible);
    const moveTo = (seq: number) => {
      visible.seq = seq;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
    };
    try {
      const user = userEvent.setup();
      renderWithApi(subject(channel.id));
      await user.click(await screen.findByRole('button', { name: 'Mark all read' }));
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.getByText('19 unread messages above')).toBeInTheDocument();

      moveTo(1);
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
      moveTo(20);
      expect(await screen.findByRole('button', { name: 'Mark all read' })).toBeInTheDocument();
    } finally {
      rect.mockRestore();
    }
  });

  it('leaves the focus alone when the mark succeeds after the reader moved on', async () => {
    const { channel } = await serveUnreadChannel();
    let answer: (() => void) | undefined;
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async () => {
        await new Promise<void>((resolve) => (answer = resolve));
        return HttpResponse.json({
          channelId: channel.id,
          lastReadSeq: '20',
          unreadCount: 0,
          mentionCount: 0,
        });
      }),
    );
    const rect = layOutFeed();
    try {
      const user = userEvent.setup();
      renderWithApi(
        <>
          {subject(channel.id)}
          <input aria-label="composer" />
        </>,
      );
      await user.click(await screen.findByRole('button', { name: 'Mark all read' }));
      await waitFor(() => {
        expect(answer).toBeDefined();
      });
      const composer = screen.getByRole('textbox', { name: 'composer' });
      await user.click(composer);
      answer?.();
      expect(await screen.findByText('Channel marked as read.')).toBeInTheDocument();
      expect(composer).toHaveFocus();
    } finally {
      rect.mockRestore();
    }
  });

  it('keeps messages unread that arrived while the tab was away and were never on screen', async () => {
    const observers = stubIntersections();
    const tab = controlTab();
    const visible = { seq: 20 };
    const rect = layOutFeed(visible);
    const { channel } = await serveUnreadChannel({ lastReadSeq: 20 });
    const marked: string[] = [];
    server.use(
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        marked.push(((await request.json()) as { seq: string }).seq);
        return HttpResponse.json({}, { status: 500 });
      }),
    );
    try {
      const { queryClient } = renderWithApi(subject(channel.id));
      await screen.findByText('foreign 20');
      tab.setActive(false);
      act(() => {
        for (let seq = 21; seq <= 40; seq += 1) {
          const arrived = message(seq, channel.id);
          applyMessageNewEvent(queryClient, channel.id, { message: arrived }, 'someone-else');
          applyChannelMessage(queryClient, { channelId: channel.id, seq: String(seq) });
        }
      });
      // The feed followed its end, as it does for a reader who is there.
      await screen.findByText('foreign 40');
      visible.seq = 36;
      tab.setActive(true);
      act(() => {
        window.dispatchEvent(new Event('resize'));
        for (const observer of observers) observer.report((seq) => seq >= 36);
      });
      expect(await screen.findByText('15 unread messages above')).toBeInTheDocument();
      await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));

      expect(marked).toEqual([]);
      expect(findChannelUnread(queryClient, channel.id, SLUG)).toMatchObject({
        lastReadSeq: '20',
        unreadCount: 20,
      });
      expect(screen.getByText('15 unread messages above')).toBeInTheDocument();
    } finally {
      rect.mockRestore();
      tab.restore();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['marks nothing when the reader left while the feed was loading', false],
    ['marks a feed that loaded before the reader came to the tab', true],
  ])('%s', async (_name, endsActive) => {
    const observers = stubIntersections();
    const tab = controlTab();
    const { channel } = await serveUnreadChannel({ lastReadSeq: 15 });
    let answer: (() => void) | undefined;
    const marked: string[] = [];
    server.use(
      http.get(`*/api/channels/${channel.id}/messages`, async () => {
        await new Promise<void>((resolve) => (answer = resolve));
        return HttpResponse.json({
          messages: Array.from({ length: 20 }, (_, index) => message(index + 1, channel.id)),
          hasMore: false,
        });
      }),
      http.post(`*/api/channels/${channel.id}/read`, async ({ request }) => {
        const { seq } = (await request.json()) as { seq: string };
        marked.push(seq);
        return HttpResponse.json({
          channelId: channel.id,
          lastReadSeq: seq,
          unreadCount: 0,
          mentionCount: 0,
        });
      }),
    );
    try {
      tab.setActive(!endsActive);
      const { queryClient } = renderWithApi(subject(channel.id));
      // The pointer is known and the feed is not there yet: the reader comes or goes now.
      await waitFor(() => {
        expect(answer).toBeDefined();
        expect(findChannelUnread(queryClient, channel.id, SLUG)).toBeDefined();
      });
      tab.setActive(endsActive);
      answer?.();
      await screen.findByText('foreign 20');
      act(() => {
        for (const observer of observers) observer.report((seq) => seq >= 16);
      });
      if (endsActive) {
        await waitFor(
          () => {
            expect(marked.at(-1)).toBe('20');
          },
          { timeout: 4_000 },
        );
      } else {
        await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
        expect(marked).toEqual([]);
      }
    } finally {
      tab.restore();
      vi.unstubAllGlobals();
    }
  });

  it('counts a first unread message cut off too far to be read as lying above', async () => {
    const { channel } = await serveUnreadChannel({ lastReadSeq: 15 });
    const original = Element.prototype.getBoundingClientRect;
    let shownOf16 = 10;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (this instanceof HTMLElement && this.dataset.virtuosoScroller !== undefined) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 500, height: 300 });
      }
      if (!(this instanceof HTMLElement) || this.dataset.messageSeq === undefined) {
        return original.call(this);
      }
      const y = (Number(this.dataset.messageSeq) - 17) * 60 + shownOf16;
      return DOMRect.fromRect({ x: 0, y, width: 500, height: 60 });
    });
    try {
      renderWithApi(subject(channel.id));
      expect(await screen.findByText('1 unread message above')).toBeInTheDocument();

      // Half of it on screen is enough to read it there.
      shownOf16 = 30;
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      await waitFor(() => {
        expect(
          screen.queryByRole('region', { name: 'Unread messages above' }),
        ).not.toBeInTheDocument();
      });
    } finally {
      rect.mockRestore();
    }
  });
});
