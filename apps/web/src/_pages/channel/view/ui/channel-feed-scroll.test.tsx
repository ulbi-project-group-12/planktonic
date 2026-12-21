import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Ref } from 'react';
import { type VirtuosoHandle, VirtuosoMockContext, type VirtuosoProps } from 'react-virtuoso';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, sessionStore } from '@/shared/api';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi } from '@/shared/lib/testing';
import { applyMessageNewEvent } from '../model/messages';
import { ChannelMessages } from './channel-messages';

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
 * A channel of `count` foreign messages. The live page answers its newest `liveTail` rows, the
 * unread window answers around the seq it is asked for — or `windowStatus` when that is not 200.
 */
async function serveChannel({
  count,
  lastReadSeq,
  liveFrom,
  windowFails = false,
}: {
  count: number;
  lastReadSeq: number;
  liveFrom: number;
  windowFails?: boolean;
}) {
  const channel = await postChannel(`scroll-${uuidv7()}`);
  const rows = Array.from({ length: count }, (_, index) => message(index + 1, channel.id));
  const listResponse = await fetch(
    `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
  );
  const channels = (await listResponse.json()) as Record<string, unknown>[];
  const entry = channels.find((item) => item.id === channel.id);
  if (!entry) throw new Error('channel missing from the mock list');
  const windowRequests: string[] = [];
  server.use(
    http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, () =>
      HttpResponse.json([
        {
          ...entry,
          lastReadSeq: String(lastReadSeq),
          unreadCount: count - lastReadSeq,
          mentionCount: 0,
        },
      ]),
    ),
    http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const aroundSeq = params.get('aroundSeq');
      if (aroundSeq !== null) {
        windowRequests.push(aroundSeq);
        if (windowFails) {
          return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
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
      return HttpResponse.json({
        messages: rows.slice(liveFrom - 1),
        hasMore: liveFrom > 1,
      });
    }),
  );
  return { channel, windowRequests };
}

describe('ChannelMessages scroll (UL-830)', () => {
  beforeEach(async () => {
    sessionStore.setState({ accessToken: undefined });
    await postWorkspace();
    await postProject();
  });

  const subject = (channelId: string) => (
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelMessages workspaceSlug={SLUG} channelId={channelId} channelProjectKey={KEY} />
    </VirtuosoMockContext>
  );

  /** A feed of 1000 px in a 300 px viewport, read to its end, with a clock the test moves. */
  async function openAtEnd(channelId: string) {
    let now = 1_000_000;
    const spies = [
      vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300),
      vi.spyOn(performance, 'now').mockImplementation(() => now),
    ];
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const { queryClient } = renderWithApi(subject(channelId), {
      queryClient: createQueryClient({ retry: false }),
    });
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
      queryClient,
      scrollTo,
      wait: (ms: number) => {
        now += ms;
      },
      growTo: (value: number) => {
        height.mockReturnValue(value);
      },
      arrive: (seq: number) => {
        act(() => {
          const arrived = message(seq, channelId);
          applyMessageNewEvent(queryClient, channelId, { message: arrived }, 'someone-else');
        });
      },
      pill: () => screen.queryByRole('button', { name: /new message/ }),
      restore: () => {
        for (const spy of [...spies, height]) spy.mockRestore();
      },
    };
  }

  it('does not cancel a big scroll without input in the settle after a new message', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20, liveFrom: 1 });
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

  it('does not undo a big wheel step up with the next arrival of a burst', async () => {
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20, liveFrom: 1 });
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
    const { channel } = await serveChannel({ count: 20, lastReadSeq: 20, liveFrom: 1 });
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
      await screen.findByText('foreign 22');
      await waitFor(() => {
        expect(view.pill()).not.toBeInTheDocument();
      });
    } finally {
      view.restore();
    }
  });

  it('keeps the cached live rows on screen when the unread window fails to load', async () => {
    const { channel } = await serveChannel({
      count: 100,
      lastReadSeq: 20,
      liveFrom: 51,
      windowFails: true,
    });
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    // The first unread (21) is far above the live page (51..100): the window must open for it,
    // its request fails, and the cached rows the reader had stay on screen.
    expect(await screen.findByText('foreign 100')).toBeInTheDocument();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('log', { name: 'Channel messages' })).toBeInTheDocument();

    // A manual retry that keeps failing leaves the rows in place.
    const user = userEvent.setup();
    await user.click(retry);
    expect(await screen.findByText('foreign 100')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Back to latest messages' }),
    ).not.toBeInTheDocument();
  });

  it('opens the window after a manual retry when the request recovers', async () => {
    let failing = true;
    const channel = await postChannel(`scroll-${uuidv7()}`);
    const rows = Array.from({ length: 100 }, (_, index) => message(index + 1, channel.id));
    const listResponse = await fetch(
      `http://api.example.invalid/api/workspaces/${SLUG}/projects/${KEY}/channels`,
    );
    const channels = (await listResponse.json()) as Record<string, unknown>[];
    const entry = channels.find((item) => item.id === channel.id);
    if (!entry) throw new Error('channel missing from the mock list');
    server.use(
      http.get(`*/api/workspaces/${SLUG}/projects/${KEY}/channels`, () =>
        HttpResponse.json([{ ...entry, lastReadSeq: '20', unreadCount: 80, mentionCount: 0 }]),
      ),
      http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
        const params = new URL(request.url).searchParams;
        const aroundSeq = params.get('aroundSeq');
        if (aroundSeq !== null) {
          if (failing) {
            return HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 });
          }
          const around = Number(aroundSeq);
          return HttpResponse.json({
            messages: rows.slice(Math.max(0, around - 6), around + 4),
            hasMore: around > 6,
            hasMoreAfter: around + 4 < 100,
          });
        }
        if (params.get('afterSeq') !== null || params.get('beforeSeq') !== null) {
          return HttpResponse.json({ messages: [], hasMore: false });
        }
        return HttpResponse.json({ messages: rows.slice(50), hasMore: true });
      }),
    );
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    expect(await screen.findByText('foreign 100')).toBeInTheDocument();
    const retry = await screen.findByRole('button', { name: 'Retry' });

    failing = false;
    const user = userEvent.setup();
    await user.click(retry);
    // The window takes over once its page is there, with the first unread message in it.
    expect(await screen.findByText('foreign 21')).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Back to latest messages' }),
    ).toBeInTheDocument();
  });
});
