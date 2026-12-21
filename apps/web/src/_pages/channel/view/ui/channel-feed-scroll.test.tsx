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

// jsdom has no scrollBy, the way the list corrects its own offset.
(Element.prototype as { scrollBy?: (options: ScrollToOptions) => void }).scrollBy ??= function (
  this: Element,
  { top = 0 },
) {
  this.scrollTop += top;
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
 * unread window fails until `window.fails` is unset, and the sidebar list, which decides whether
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
  const window = { fails: true, requests: 0 };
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
    http.get(`*/api/channels/${channel.id}/messages`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const aroundSeq = params.get('aroundSeq');
      if (aroundSeq !== null) {
        window.requests += 1;
        if (window.fails) {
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
      return HttpResponse.json({ messages: rows.slice(liveFrom - 1), hasMore: liveFrom > 1 });
    }),
  );
  return { channel, window };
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
    const { channel, window } = await serveChannel({
      count: 100,
      lastReadSeq: 20,
      liveFrom: 51,
      listHeld,
    });
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    expect(await screen.findByText('foreign 100')).toBeInTheDocument();
    releaseList(undefined);
    return { window, retry: await screen.findByRole('button', { name: 'Retry' }) };
  }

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

    window.fails = false;
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    // The window takes over once its page is there, with the first unread message in it.
    expect(await screen.findByText('foreign 21')).toBeInTheDocument();
    expect(screen.queryByText('foreign 100')).not.toBeInTheDocument();
  });

  it('gives up a failed unread window for the live rows', async () => {
    await openWindowOverLiveRows();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Back to latest messages' }));
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByText('foreign 100')).toBeInTheDocument();
  });

  it('does not show the newest messages first when a channel opens in a window', async () => {
    const { channel } = await serveChannel({ count: 100, lastReadSeq: 20, liveFrom: 51 });
    renderWithApi(subject(channel.id), { queryClient: createQueryClient({ retry: false }) });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('log', { name: 'Channel messages' })).not.toBeInTheDocument();
  });
});
