import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ChannelResponse, MESSAGE_NEW_EVENT, type MessageResponse } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { apiFetch, getSocket, PAGE_CONFIRM_LIMIT_MS, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi, resetReconnectsAround, startTestSession } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { messagesQueryKey } from '../model/messages';
import { closeThread, openThread } from '../model/thread';
import { useMarkRead } from '../model/use-mark-read';
import { ChannelView } from './channel-view';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../model/use-mark-read', async (original) => {
  const real = await original<{ useMarkRead: typeof useMarkRead }>();
  return { ...real, useMarkRead: vi.fn(real.useMarkRead) };
});
(Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

type Part = 'channel' | 'feed' | 'thread';
type Mode = 'good' | 'broken' | 'unreachable' | 'refused' | 'held';
type Handler = (...args: unknown[]) => void;

const REPLY_ID = uuidv7();

const post = <T,>(url: string, body: object) =>
  apiFetch<T>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

let slug: string;
let channelId: string;
let root: MessageResponse;
let modes: Record<Part, Mode>;
let held: (() => void)[];
/** What the api took: sent messages and replies. */
let accepted: string[];
let transport: ReturnType<typeof fakeTransport>;
let style: HTMLStyleElement;

function fakeTransport() {
  const listeners = new Map<string, Set<Handler>>();
  const on = (event: string, listener: Handler) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
  };
  const off = (event: string, listener: Handler) => {
    listeners.get(event)?.delete(listener);
  };
  return {
    on,
    off,
    io: { on: vi.fn(), off: vi.fn() },
    connected: false,
    active: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    volatile: { emit: vi.fn() },
    emit: vi.fn(),
    hear: (event: string, payload?: unknown) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
    },
  };
}

resetReconnectsAround();

beforeEach(async () => {
  // jsdom loads no Tailwind, and what is hidden is the whole point here.
  style = document.createElement('style');
  // Virtuoso waits, out of view, for sizes that never come.
  style.textContent = `.invisible { visibility: hidden } .visible { visibility: visible }
    [style*='visibility'] { visibility: inherit !important }`;
  document.head.append(style);
  startTestSession();
  resetComposerDrafts();
  transport = fakeTransport();
  vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  slug = `reconnect-${uuidv7().slice(-8)}`;
  await post('/api/workspaces', { name: 'Team', slug });
  await post(`/api/workspaces/${slug}/projects`, { name: 'Web', key: 'WEB' });
  const channel = await post<ChannelResponse>(`/api/workspaces/${slug}/projects/WEB/channels`, {
    name: 'secret-plans',
  });
  channelId = channel.id;
  const messages = `/api/channels/${channelId}/messages`;
  root = await post<MessageResponse>(messages, { clientMsgId: uuidv7(), body: 'Root text' });
  modes = { channel: 'good', feed: 'good', thread: 'good' };
  held = [];
  accepted = [];
  const gate = async (part: Part) => {
    if (modes[part] === 'held') await new Promise<void>((resolve) => held.push(resolve));
    const mode = modes[part];
    if (mode === 'broken') return HttpResponse.json(null, { status: 503 });
    if (mode === 'unreachable') return HttpResponse.error();
    if (mode === 'refused') {
      return HttpResponse.json({ code: 'channel.not_found', message: 'gone' }, { status: 404 });
    }
    // To the mock api.
    return undefined;
  };
  server.use(
    http.get(`*/api/workspaces/${slug}/channels/${channelId}`, () => gate('channel')),
    http.get(`*${messages}`, () => gate('feed')),
    http.post(`*${messages}`, async ({ request }) => {
      accepted.push(((await request.clone().json()) as { body: string }).body);
    }),
    http.get(
      `*${messages}/:rootId/replies`,
      async () =>
        (await gate('thread')) ??
        HttpResponse.json({
          root: {
            ...root,
            thread: { replyCount: 1, lastReplyAt: root.createdAt, recentReplierIds: [] },
          },
          replies: [{ ...root, id: REPLY_ID, parentId: root.id, threadSeq: 1, body: 'Old reply' }],
          hasMore: false,
        }),
    ),
  );
});

afterEach(() => {
  act(() => {
    closeThread();
  });
  style.remove();
});

function Page() {
  useChannelAccessEvents();
  return (
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelView workspaceSlug={slug} channelId={channelId} />
    </VirtuosoMockContext>
  );
}

const main = () => within(screen.getByRole('main'));
const panel = () => within(screen.getByRole('complementary', { name: 'Thread' }));
const field = (scope = main()) => scope.getByRole<HTMLTextAreaElement>('combobox');

async function open() {
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  const { queryClient } = renderWithApi(<Page />);
  const settled = () =>
    waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
  const connect = () => {
    act(() => {
      transport.connected = true;
      transport.hear('connect');
    });
  };
  connect();
  await screen.findByText('Root text', {}, { timeout: 4000 });
  await settled();
  return {
    queryClient,
    settled,
    user: userEvent.setup(),
    reconnect: () => {
      act(() => {
        transport.connected = false;
        transport.hear('disconnect', 'transport close');
      });
      connect();
    },
    hear: (event: string, payload: unknown) => {
      act(() => {
        transport.hear(event, payload);
      });
    },
  };
}

const live = (body: string, seq: string): { message: MessageResponse } => ({
  message: { ...root, id: uuidv7(), clientMsgId: uuidv7(), seq, body },
});
/** One macrotask: React Query tells its observers in the next one. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const nextSeq = () => String(BigInt(root.seq) + 1n);

describe('the channel page after a reconnect (UL-1120)', () => {
  it('shows all the same while it is read again, and after a good answer', async () => {
    const { reconnect, settled, user } = await open();
    await user.type(field(), 'Half a thought');
    modes = { channel: 'held', feed: 'held', thread: 'held' };
    reconnect();
    await waitFor(() => {
      expect(held.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByText('Root text')).toBeVisible();
    expect(main().getByRole('button', { name: 'Send' })).toBeEnabled();
    modes = { channel: 'good', feed: 'good', thread: 'good' };
    for (const go of held.splice(0)) go();
    await settled();
    expect(screen.getByText('Root text')).toBeVisible();
    expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
    expect(field()).toHaveValue('Half a thought');
  }, 15_000);

  it.each([
    ['feed', 'broken'],
    ['feed', 'unreachable'],
    ['channel', 'broken'],
    ['channel', 'unreachable'],
  ] as const)(
    'hides the old data when the reread of the %s fails (%s), and keeps the typed text',
    async (part, failure) => {
      const { reconnect, user, hear } = await open();
      await user.type(field(), 'Half a thought');
      field().setSelectionRange(2, 6);
      modes[part] = failure;
      reconnect();
      const notice = await screen.findByTestId('unconfirmed-notice');
      const retry = await within(notice).findByRole('button', { name: 'Retry' });
      expect(screen.getByText('Root text')).not.toBeVisible();
      expect(screen.queryByRole('log')).not.toBeInTheDocument();
      // The name goes only when the channel itself is unconfirmed.
      const name = screen.getByText('secret-plans');
      if (part === 'channel') expect(name).not.toBeVisible();
      else expect(name).toBeVisible();
      if (part === 'channel') expect(document.body.innerHTML).not.toContain('title="secret-plans"');

      const input = field();
      expect(input).toHaveFocus();
      expect([input.value, input.selectionStart, input.selectionEnd]).toEqual([
        'Half a thought',
        2,
        6,
      ]);
      expect(vi.mocked(useMarkRead).mock.lastCall?.[1]).toBeNull();

      // Typing goes on; nothing leaves.
      await user.type(input, ' more');
      expect(main().getByRole('button', { name: 'Send' })).toBeDisabled();
      expect(input).toHaveAccessibleDescription(/once the page has loaded again/);
      await user.keyboard('{Enter}');
      expect(accepted).toEqual([]);

      // A live message brings nothing back.
      hear(MESSAGE_NEW_EVENT, live('Said meanwhile', nextSeq()));
      await settle();
      expect(screen.getByText('Root text')).not.toBeVisible();

      modes[part] = 'good';
      await user.click(retry);
      await waitFor(() => {
        expect(screen.getByText('Root text')).toBeVisible();
      });
      expect(screen.getByText('secret-plans')).toBeVisible();
      expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
      // Retry went with its notice.
      expect(screen.getByRole('log')).toHaveFocus();
      expect(field()).toHaveValue('Half a thought more');
      expect(main().getByRole('button', { name: 'Send' })).toBeEnabled();
      expect(vi.mocked(useMarkRead).mock.lastCall?.[1]).not.toBeNull();
    },
    15_000,
  );

  it('keeps a message that came while the feed was hidden', async () => {
    const { reconnect, hear, user } = await open();
    modes.channel = 'broken';
    reconnect();
    const notice = await screen.findByTestId('unconfirmed-notice');
    hear(MESSAGE_NEW_EVENT, live('Said meanwhile', nextSeq()));
    modes.channel = 'good';
    await user.click(await within(notice).findByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText('Said meanwhile')).toBeVisible();
    });
  }, 15_000);

  it('hides the data that nobody has confirmed within the limit', async () => {
    const { reconnect } = await open();
    modes.feed = 'held';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      reconnect();
      await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
      expect(screen.getByText('Root text')).toBeVisible();
      await act(() => vi.advanceTimersByTimeAsync(1600));
      expect(screen.getByText('Root text')).not.toBeVisible();
      expect(screen.getByTestId('unconfirmed-notice')).toHaveTextContent('Loading messages');
    } finally {
      vi.useRealTimers();
    }
    modes.feed = 'good';
    for (const go of held.splice(0)) go();
    await waitFor(() => {
      expect(screen.getByText('Root text')).toBeVisible();
    });
  }, 20_000);

  it('keeps the focus on Retry through a read that fails again', async () => {
    const { reconnect, settled, user } = await open();
    modes.feed = 'broken';
    reconnect();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    await settled();
    modes.feed = 'held';
    await user.click(retry);
    await waitFor(() => {
      expect(held).toHaveLength(1);
    });
    expect(retry).toHaveAttribute('aria-busy', 'true');
    // Chromium takes the focus from a disabled button, jsdom does not.
    expect(retry).toBeEnabled();
    // Pressed again, it gives the slow read up and asks anew.
    await user.click(retry);
    await waitFor(() => {
      expect(held).toHaveLength(2);
    });
    expect(retry).toHaveFocus();
    modes.feed = 'broken';
    for (const go of held.splice(0)) go();
    await waitFor(() => {
      expect(retry).not.toHaveAttribute('aria-busy');
    });
    expect(retry).toHaveFocus();
  }, 15_000);

  it('does not hide the feed of a server that takes 6 s for each of its two reads', async () => {
    const { reconnect } = await open();
    modes.feed = 'held';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      reconnect();
      for (let read = 0; read < 2; read += 1) {
        await waitFor(() => {
          expect(held).toHaveLength(1);
        });
        await act(() => vi.advanceTimersByTimeAsync(6000));
        expect(screen.getByText('Root text')).toBeVisible();
        modes.feed = 'good';
        held.pop()!();
        // This one is let through, the next one waits again.
        await Promise.resolve();
        await Promise.resolve();
        modes.feed = 'held';
      }
      await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS));
    } finally {
      vi.useRealTimers();
    }
    expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
  }, 20_000);

  it('asks anew on Retry when nobody answers, and gives the old read up', async () => {
    const { reconnect, user } = await open();
    const signals: AbortSignal[] = [];
    server.use(
      http.get(`*/api/workspaces/${slug}/channels/${channelId}`, async ({ request }) => {
        signals.push(request.signal);
        await new Promise<void>((resolve) => held.push(resolve));
      }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      reconnect();
      await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS + 100));
    } finally {
      vi.useRealTimers();
    }
    expect(screen.getByTestId('unconfirmed-notice')).toHaveTextContent('Loading messages');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(signals).toHaveLength(2);
    });
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
    for (const go of held.splice(0)) go();
    await waitFor(() => {
      expect(screen.getByText('Root text')).toBeVisible();
    });
  }, 20_000);

  it.each(['feed', 'thread'] as const)(
    'deletes nothing from a %s that is hidden, and says why',
    async (place) => {
      const { reconnect, settled, user } = await open();
      const deleted = vi.fn();
      server.use(
        http.delete('*/api/channels/:id/messages/*', () => {
          deleted();
          return HttpResponse.json(null, { status: 503 });
        }),
      );
      const scope = place === 'thread' ? panel : main;
      const text = place === 'thread' ? 'Old reply' : 'Root text';
      if (place === 'thread') {
        act(() => {
          openThread(channelId, root.id);
        });
        await panel().findByText(text);
        await settled();
      }
      await user.hover(scope().getByText(text).closest('article')!);
      const actions = within(scope().getByText(text).closest('article')!);
      await user.click(await actions.findByRole('button', { name: /actions/i }));
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      const dialog = within(await screen.findByRole('dialog', { name: 'Delete message' }));
      const why = () => dialog.getByText(/once the page has loaded again/);
      expect(why()).toHaveClass('invisible');
      modes[place] = 'broken';
      reconnect();
      await waitFor(() => {
        expect(dialog.getByRole('button', { name: 'Delete' })).toBeDisabled();
      });
      expect(why()).not.toHaveClass('invisible');
      modes[place] = 'good';
      reconnect();
      await waitFor(() => {
        expect(dialog.getByRole('button', { name: 'Delete' })).toBeEnabled();
      });
      expect(deleted).not.toHaveBeenCalled();
    },
    20_000,
  );

  it('leaves an open editor and its text in view, and closes an open menu', async () => {
    const { reconnect, user } = await open();
    const openMenu = async () => {
      await user.hover(screen.getByText('Root text').closest('article')!);
      await user.click(await screen.findByRole('button', { name: 'Message actions' }));
      await screen.findByRole('menu');
    };
    modes.feed = 'broken';
    await openMenu();
    reconnect();
    await screen.findByTestId('unconfirmed-notice');
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    modes.feed = 'good';
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByText('Root text')).toBeVisible();
    });

    await openMenu();
    await user.click(screen.getByRole('menuitem', { name: 'Add reaction' }));
    await screen.findByRole('dialog', { name: 'Add reaction' });
    modes.feed = 'broken';
    reconnect();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
    modes.feed = 'good';
    reconnect();
    await user.click(await screen.findByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.getByText('Root text')).toBeVisible();
    });

    await openMenu();
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    const editor = await screen.findByRole('textbox', { name: 'Edit message' });
    await user.type(editor, ' edited');
    modes.feed = 'broken';
    reconnect();
    await screen.findByTestId('unconfirmed-notice');
    // Not `toBeVisible`: it takes what is in a hidden box for hidden.
    expect(getComputedStyle(editor).visibility).toBe('visible');
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue('Root text edited');
  }, 20_000);

  it.each(['broken', 'unreachable'] as const)(
    'hides a thread whose reread fails (%s), and nothing of its composer',
    async (failure) => {
      const { reconnect, settled, user } = await open();
      act(() => {
        openThread(channelId, root.id);
      });
      await panel().findByText('Old reply');
      await settled();
      await user.type(field(panel()), 'My answer');
      modes.thread = failure;
      reconnect();
      await panel().findByTestId('unconfirmed-notice');
      const retry = await panel().findByRole('button', { name: 'Retry' });
      expect(panel().getByText('Old reply')).not.toBeVisible();
      // The feed has been confirmed.
      expect(main().getByText('Root text')).toBeVisible();
      expect(field(panel())).toHaveValue('My answer');
      expect(field(panel())).toHaveFocus();
      expect(panel().getByRole('button', { name: 'Send' })).toBeDisabled();
      modes.thread = 'good';
      await user.click(retry);
      await waitFor(() => {
        expect(panel().getByText('Old reply')).toBeVisible();
      });
      expect(panel().getByRole('button', { name: 'Send' })).toBeEnabled();
    },
    15_000,
  );

  it.each(['channel', 'thread'] as const)(
    'keeps an unsent message of the %s in view, and waits with its Retry',
    async (place) => {
      const { reconnect, settled, user } = await open();
      if (place === 'thread') {
        act(() => {
          openThread(channelId, root.id);
        });
        await panel().findByText('Old reply');
        await settled();
      }
      server.use(
        http.post(/\/messages(\/[^/]+\/replies)?$/, () => HttpResponse.json(null, { status: 503 })),
      );
      const scope = place === 'thread' ? panel : main;
      await user.type(field(scope()), 'Not gone yet{Enter}');
      const retry = await scope().findByRole('button', { name: 'Retry' });
      modes[place === 'thread' ? 'thread' : 'feed'] = 'broken';
      reconnect();
      await scope().findByTestId('unconfirmed-notice');
      expect(getComputedStyle(scope().getByText('Not gone yet')).visibility).toBe('visible');
      expect(retry).toBeDisabled();
    },
    15_000,
  );

  it('closes the channel on a refusal as before, hidden or not', async () => {
    const { reconnect, user } = await open();
    modes.channel = 'broken';
    reconnect();
    await screen.findByTestId('unconfirmed-notice');
    modes.channel = 'refused';
    modes.feed = 'refused';
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Channel not found or no access')).toBeVisible();
    expect(screen.queryByText('Root text')).not.toBeInTheDocument();
  }, 15_000);

  /**
   * Reconnects, answers good and bad and late, live messages, typing, sending and Retry in random
   * order: the typed text is always what was typed, what is hidden is hidden whole, and a message
   * goes out exactly when Send was offered.
   */
  it.each([1, 2, 3, 4, 5, 6])(
    'loses no text and sends nothing unseen in any order (seed %i)',
    async (seed) => {
      let random = seed * 7919;
      const below = (n: number) => {
        random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
        return (random >> 8) % n;
      };
      const { queryClient, reconnect, hear, settled } = await open();
      const answers: Mode[] = ['good', 'broken', 'unreachable', 'held'];
      const sent: string[] = [];
      let typed = '';
      for (let step = 0; step < 40; step += 1) {
        const act = below(8);
        if (act === 0 || act === 1) {
          modes.channel = answers[below(4)]!;
          modes.feed = answers[below(4)]!;
          reconnect();
        } else if (act === 2) {
          const hold = { ...modes };
          modes = { channel: 'good', feed: answers[below(3)]!, thread: 'good' };
          for (const go of held.splice(0)) go();
          await settled();
          if (hold.channel === 'broken') modes.channel = 'broken';
        } else if (act === 3) {
          typed = `${typed} w${String(step)}`.trim();
          fireEvent.change(field(), { target: { value: typed } });
        } else if (act === 4) {
          const isOffered = !main().getByRole<HTMLButtonElement>('button', { name: 'Send' })
            .disabled;
          fireEvent.keyDown(field(), { key: 'Enter' });
          if (isOffered) {
            sent.push(typed);
            typed = '';
            await waitFor(() => {
              expect(accepted).toHaveLength(sent.length);
            });
          }
        } else if (act === 5) {
          const body = `Live ${String(step)}`;
          // Far above what the mock api counts, so no two messages share a number.
          hear(MESSAGE_NEW_EVENT, live(body, String(BigInt(root.seq) + 1000n + BigInt(step))));
        } else if (act === 6) {
          // What an own edit, a reaction or a new task does to a read under way.
          await queryClient.cancelQueries({ queryKey: messagesQueryKey(channelId) });
        } else {
          const retry = within(screen.getByRole('main')).queryByRole('button', { name: 'Retry' });
          if (retry) fireEvent.click(retry);
        }
        await settle();

        expect(field()).toHaveValue(typed);
        expect(accepted).toEqual(sent);
        // Too much missed: the feed starts anew, as before, with its own loading and error screens.
        await waitFor(() => {
          const isHidden = screen.queryByTestId('unconfirmed-notice') !== null;
          const text = screen.queryByText('Root text');
          if (text) expect(text.closest('.invisible') !== null).toBe(isHidden);
          if (isHidden) expect(main().getByRole('button', { name: 'Send' })).toBeDisabled();
        });
      }
      modes = { channel: 'good', feed: 'good', thread: 'good' };
      for (const go of held.splice(0)) go();
      reconnect();
      await waitFor(() => {
        expect(screen.queryByTestId('unconfirmed-notice')).not.toBeInTheDocument();
      });
      await settled();
      expect(field()).toHaveValue(typed);
      expect(accepted).toEqual(sent);
      // In the cache: the list draws only the rows near its end.
      const feed = JSON.stringify(queryClient.getQueryData(messagesQueryKey(channelId)));
      for (const body of sent) expect(feed.split(`"body":"${body}"`)).toHaveLength(2);
    },
    30_000,
  );
});
