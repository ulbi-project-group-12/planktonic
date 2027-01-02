import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ChannelResponse, MESSAGE_NEW_EVENT, type MessageResponse } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { useProjects } from '@/entities/project';
import { apiFetch, getSocket, PAGE_CONFIRM_LIMIT_MS, sessionStore } from '@/shared/api';
import { aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { uuidv7 } from '@/shared/lib';
import { renderWithApi, resetReconnectsAround, startTestSession } from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { resetComposerDrafts } from '../model/composer-drafts';
import { FEED_RECOVERY_INTERVAL_MS } from '../model/messages';
import { closeThread, openThread, threadQueryKey } from '../model/thread';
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
  // As the sidebar does: the actions of a thread are for the members of its project.
  useProjects(slug);
  return (
    <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
      <ChannelView workspaceSlug={slug} channelId={channelId} aiAssistant />
      <Toaster />
    </VirtuosoMockContext>
  );
}

const main = () => within(screen.getByRole('main'));
const panel = () => within(screen.getByRole('complementary', { name: 'Thread' }));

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

/** The windows filled with the text of a message, and where each is opened. */
const WINDOWS = [
  ['Create task', 'feed', 'Task from message'],
  ['Save as decision', 'feed', 'Save as decision'],
  ['Save as decision', 'thread', 'Save as decision'],
] as const;
type Place = (typeof WINDOWS)[number][1];

/** What the window sent, and how the api answers it. */
let sent: { title: string; text: string }[];
let answerSave: () => Response | Promise<Response>;

beforeEach(() => {
  sent = [];
  answerSave = () =>
    HttpResponse.json({ key: 'WEB-1', title: 'x', status: 'TODO', version: 1 }, { status: 201 });
  const take = async ({ request }: { request: Request }) => {
    const data = (await request.json()) as { title: string; body?: string; description?: string };
    sent.push({ title: data.title, text: data.body ?? data.description ?? '' });
    return answerSave();
  };
  server.use(
    http.post(`*/api/workspaces/${slug}/projects/WEB/tasks`, take),
    http.post(`*/api/workspaces/${slug}/projects/WEB/decisions`, take),
  );
});

type View = Awaited<ReturnType<typeof open>>;

async function openWindow({ user, settled }: View, action: string, place: Place) {
  if (place === 'thread') {
    if (!screen.queryByRole('complementary', { name: 'Thread' })) {
      act(() => {
        openThread(channelId, root.id);
      });
    }
    await panel().findByText('Old reply');
    await settled();
    await user.click(await panel().findByRole('button', { name: action }));
  } else {
    const row = main().getByText('Root text').closest('article')!;
    await user.hover(row);
    await user.click(await within(row).findByRole('button', { name: /actions/i }));
    await user.click(await screen.findByRole('menuitem', { name: action }));
  }
  const dialog = await screen.findByRole('dialog');
  await settled();
  const [title, text] = within(dialog).getAllByRole<HTMLInputElement>('textbox', { hidden: true });
  const buttons = within(dialog).getAllByRole<HTMLButtonElement>('button', { hidden: true });
  return {
    dialog,
    title: title!,
    text: text!,
    submit: buttons.find(({ type }) => type === 'submit')!,
    note: () => within(dialog).getByText(/once the page has loaded again/),
  };
}

/** The notice and its button are under the window, out of reach of the accessibility tree. */
const retry = (place: Place) => {
  const notices = screen.getAllByTestId('unconfirmed-notice');
  const notice = notices.find(
    (element) => (element.closest('aside') !== null) === (place === 'thread'),
  );
  fireEvent.click(notice!.querySelector('button')!);
};
const isInView = (element: HTMLElement) => getComputedStyle(element).visibility !== 'hidden';
/** The message in view. A thread that is refused says nothing of its message in the feed. */
const shownText = (place: Place) =>
  screen
    .queryAllByText('Root text')
    .filter((element) => isInView(element) && (place === 'feed' || !element.closest('main')));
const hiddenNow = async (element: HTMLElement) => {
  await waitFor(() => {
    expect(element).not.toBeVisible();
  });
};

describe.each(WINDOWS)(
  'the window "%s" over the %s after a reconnect (UL-1128)',
  (action, place) => {
    it.each(['broken', 'unreachable'] as const)(
      'hides the text of the message while the page is unconfirmed: %s',
      async (mode) => {
        const view = await open();
        const { title, text, submit, note, dialog } = await openWindow(view, action, place);
        expect(title).toHaveValue('Root text');
        expect(title).toBeVisible();
        expect(note()).toHaveClass('invisible');
        modes[place] = mode;
        view.reconnect();
        await hiddenNow(title);
        // A text taken from the message too, or an empty field that nobody has touched.
        expect(text).not.toBeVisible();
        expect(submit).toBeDisabled();
        expect(note()).not.toHaveClass('invisible');
        fireEvent.submit(dialog.querySelector('form')!);
        await settle();
        expect(sent).toEqual([]);

        view.hear(MESSAGE_NEW_EVENT, live('Said meanwhile', nextSeq()));
        await settle();
        expect(title).not.toBeVisible();

        modes[place] = 'good';
        retry(place);
        await waitFor(() => {
          expect(title).toBeVisible();
        });
        expect(title).toHaveValue('Root text');
        expect(submit).toBeEnabled();
        expect(note()).toHaveClass('invisible');
      },
      15_000,
    );

    it('keeps what was typed in view, also when it is cleared or as it was', async () => {
      const view = await open();
      const { title, text, submit } = await openWindow(view, action, place);
      fireEvent.change(title, { target: { value: 'Root text, mine' } });
      modes[place] = 'broken';
      view.reconnect();
      await hiddenNow(text);
      expect(title).toBeVisible();
      fireEvent.change(title, { target: { value: 'Root text' } });
      expect(title).toBeVisible();
      fireEvent.change(title, { target: { value: '' } });
      expect(title).toBeVisible();
      expect(title).toHaveValue('');
      expect(submit).toBeDisabled();
      fireEvent.change(title, { target: { value: 'Typed in the window' } });

      modes[place] = 'good';
      retry(place);
      await waitFor(() => {
        expect(text).toBeVisible();
      });
      expect(title).toHaveValue('Typed in the window');
      fireEvent.change(text, { target: { value: 'Reasons' } });
      await view.user.click(submit);
      await waitFor(() => {
        expect(sent).toEqual([{ title: 'Typed in the window', text: 'Reasons' }]);
      });
    }, 15_000);

    it('keeps an edited text that came back after a failed save, and hides the rest', async () => {
      const view = await open();
      answerSave = () => HttpResponse.error();
      const first = await openWindow(view, action, place);
      fireEvent.change(first.text, { target: { value: 'My reasons' } });
      await view.user.click(first.submit);
      await waitFor(() => {
        expect(sent).toHaveLength(1);
      });
      await within(first.dialog).findByRole('alert');
      fireEvent.click(within(first.dialog).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      const second = await openWindow(view, action, place);
      expect(second.text).toHaveValue('My reasons');
      modes[place] = 'broken';
      view.reconnect();
      await hiddenNow(second.title);
      expect(second.text).toBeVisible();
      expect(second.submit).toBeDisabled();
    }, 15_000);

    it('gives the focus back to a field that was hidden', async () => {
      const view = await open();
      const { title } = await openWindow(view, action, place);
      title.focus();
      modes[place] = 'broken';
      view.reconnect();
      await hiddenNow(title);
      // Chromium takes the focus from what is hidden, jsdom does not.
      title.blur();
      modes[place] = 'good';
      retry(place);
      await waitFor(() => {
        expect(title).toBeVisible();
      });
      await waitFor(() => {
        expect(title).toHaveFocus();
      });
    }, 15_000);

    it('changes nothing after a short loss with a good reread', async () => {
      const view = await open();
      const { dialog, title, submit } = await openWindow(view, action, place);
      fireEvent.change(title, { target: { value: 'Typed' } });
      const before = dialog.outerHTML;
      view.reconnect();
      await settle();
      expect(dialog.outerHTML).toBe(before);
      await view.settled();
      await settle();
      expect(dialog.outerHTML).toBe(before);
      expect(submit).toBeEnabled();
    }, 15_000);

    it('hides the text when nobody has answered within the limit', async () => {
      const view = await open();
      const { title } = await openWindow(view, action, place);
      modes[place] = 'held';
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        view.reconnect();
        await act(() => vi.advanceTimersByTimeAsync(PAGE_CONFIRM_LIMIT_MS - 1500));
        expect(title).toBeVisible();
        await act(() => vi.advanceTimersByTimeAsync(1600));
        expect(title).not.toBeVisible();
      } finally {
        vi.useRealTimers();
      }
      modes[place] = 'good';
      for (const go of held.splice(0)) go();
      await waitFor(() => {
        expect(title).toBeVisible();
      });
    }, 20_000);

    it('shows nothing of a message the api refuses, and keeps what was typed', async () => {
      const view = await open();
      const { title, text } = await openWindow(view, action, place);
      fireEvent.change(text, { target: { value: 'My reasons' } });
      modes[place] = 'refused';
      view.reconnect();
      await waitFor(() => {
        const shown = [...document.querySelectorAll<HTMLInputElement>('input, textarea')]
          .filter(isInView)
          .map(({ value }) => value);
        expect(shown.join()).not.toContain('Root text');
        expect(shownText(place)).toEqual([]);
      });
      if (place === 'feed') {
        expect(text).toBeVisible();
        expect(text).toHaveValue('My reasons');
      } else {
        // The window goes with its thread, and the text is offered to copy.
        expect(title).not.toBeInTheDocument();
        expect(await screen.findByRole('button', { name: 'Copy my text' })).toBeInTheDocument();
      }
      modes[place] = 'broken';
      view.reconnect();
      await view.settled();
      expect(shownText(place)).toEqual([]);
      if (place === 'feed') {
        expect(title).not.toBeVisible();
        modes[place] = 'good';
        view.reconnect();
        await waitFor(() => {
          expect(title).toBeVisible();
        });
        expect(text).toHaveValue('My reasons');
      }
    }, 15_000);

    it.each([1, 2, 3, 4])(
      'shows the text only on a confirmed page and sends only what is offered (seed %i)',
      async (seed) => {
        let random = seed * 7919;
        const below = (n: number) => {
          random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
          return (random >> 8) % n;
        };
        const view = await open();
        const { dialog, title, text, submit, note } = await openWindow(view, action, place);
        // The window stays open: nothing is ever saved.
        answerSave = () => HttpResponse.json(null, { status: 503 });
        const typed: { title?: string; text?: string } = {};
        const answers: Mode[] = ['good', 'broken', 'unreachable', 'held'];
        let count = 0;
        for (let step = 0; step < 30; step += 1) {
          const what = below(7);
          if (what <= 1) {
            modes[place] = answers[below(4)]!;
            view.reconnect();
          } else if (what === 2) {
            modes[place] = answers[below(3)]!;
            for (const go of held.splice(0)) go();
            await view.settled();
          } else if (what === 3) {
            const name = below(2) === 0 ? 'title' : 'text';
            typed[name] = below(4) === 0 ? '' : `Typed ${String(step)}`;
            fireEvent.change(name === 'title' ? title : text, { target: { value: typed[name] } });
          } else if (what === 4) {
            const isOffered = !submit.disabled;
            const isValid = title.value !== '' && (action === 'Create task' || text.value !== '');
            fireEvent.submit(dialog.querySelector('form')!);
            if (isOffered && isValid) count += 1;
            await waitFor(() => {
              expect(sent).toHaveLength(count);
            });
            await waitFor(() => {
              expect(title).not.toHaveAttribute('readonly');
            });
          } else if (what === 5) {
            const body = `Live ${String(step)}`;
            view.hear(
              MESSAGE_NEW_EVENT,
              live(body, String(BigInt(root.seq) + 1000n + BigInt(step))),
            );
          } else if (screen.queryAllByTestId('unconfirmed-notice').length > 0) retry(place);
          await settle();

          await waitFor(() => {
            const isHidden = screen.queryAllByTestId('unconfirmed-notice').length > 0;
            expect(isInView(title)).toBe(!isHidden || typed.title !== undefined);
            expect(isInView(text)).toBe(!isHidden || typed.text !== undefined);
            expect(submit.disabled).toBe(isHidden);
            expect(note().classList.contains('invisible')).toBe(!isHidden);
          });
          expect(title).toHaveValue(typed.title ?? 'Root text');
          expect(sent).toHaveLength(count);
        }
      },
      30_000,
    );
  },
);

describe('a window over a thread that cannot be read again (UL-1128)', () => {
  it('comes back by itself within a minute, as over the feed', async () => {
    const view = await open();
    const { title } = await openWindow(view, 'Save as decision', 'thread');
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    try {
      modes.thread = 'broken';
      view.reconnect();
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(title).not.toBeVisible();
      modes.thread = 'good';
      await act(() => vi.advanceTimersByTimeAsync(FEED_RECOVERY_INTERVAL_MS));
      await waitFor(() => {
        expect(title).toBeVisible();
      });
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  /**
   * A thread of three pages with a window over it, where each request takes 25 s. After a reconnect
   * the request for what was missed goes first; the whole read begins when the thread is hidden.
   */
  async function openLongThread(doesHang: (read: number) => boolean = () => false) {
    const view = await open();
    const { title } = await openWindow(view, 'Save as decision', 'thread');
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    const pageAfter = (after: number) => ({
      root: {
        ...root,
        thread: { replyCount: 3, lastReplyAt: root.createdAt, recentReplierIds: [] },
      },
      replies: [
        {
          ...root,
          id: uuidv7(),
          parentId: root.id,
          threadSeq: after + 1,
          body: `Reply ${String(after)}`,
        },
      ],
      hasMore: after < 2,
    });
    const reads = { begun: 0, givenUp: 0, pages: 0 };
    server.use(
      http.get(`*/api/channels/${channelId}/messages/:rootId/replies`, async ({ request }) => {
        const after = Number(new URL(request.url).searchParams.get('afterThreadSeq'));
        if (after === 0) reads.begun += 1;
        if (after < 3) {
          reads.pages += 1;
          request.signal.addEventListener('abort', () => (reads.givenUp += 1));
        }
        const isHanging = after === 0 && doesHang(reads.begun);
        await new Promise<void>((resolve) => {
          if (!isHanging) setTimeout(resolve, 25_000);
        });
        if (after === 3) return HttpResponse.json({ ...pageAfter(2), replies: [] });
        return HttpResponse.json(pageAfter(after));
      }),
    );
    act(() => {
      view.queryClient.setQueryData(threadQueryKey(channelId, root.id), {
        pages: [0, 1, 2].map(pageAfter),
        pageParams: [0, 1, 2],
      });
    });
    view.reconnect();
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    return { title, reads, pass };
  }

  it('lets a read that takes longer than a minute end', async () => {
    try {
      const { title, reads, pass } = await openLongThread();
      await pass(PAGE_CONFIRM_LIMIT_MS + 1000);
      expect(title).not.toBeVisible();
      await pass(76_000);
      expect(reads).toEqual({ begun: 1, givenUp: 0, pages: 3 });
      expect(title).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('gives up a slow read for a press of Retry only, and begins one', async () => {
    try {
      const { title, reads, pass } = await openLongThread();
      await pass(20_000);
      retry('thread');
      await pass(1000);
      expect(reads).toEqual({ begun: 2, givenUp: 1, pages: 2 });
      await pass(80_000);
      expect(reads).toEqual({ begun: 2, givenUp: 1, pages: 4 });
      expect(title).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('replaces a read that hangs, once the limit of a request has ended it', async () => {
    try {
      const { title, reads, pass } = await openLongThread((read) => read === 1);
      // The time limit of a request (`REQUEST_TIMEOUT_MS`) is 30 s.
      await pass(PAGE_CONFIRM_LIMIT_MS + 30_000 + 1000);
      expect(reads).toEqual({ begun: 1, givenUp: 1, pages: 1 });
      expect(title).not.toBeVisible();
      await pass(FEED_RECOVERY_INTERVAL_MS + 50_000);
      expect(reads).toEqual({ begun: 2, givenUp: 1, pages: 4 });
      expect(title).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});

it('tells the window of suggested tasks over a thread, too (UL-1128)', async () => {
  const request = {
    ...aiRequestMock('done'),
    kind: 'TASKS',
    result: {
      text: 'x',
      sufficient: true,
      citations: [],
      taskDrafts: [{ title: 'Model title', description: '', assigneeId: null }],
    },
  };
  server.use(
    http.post('*/api/ai/requests', () => HttpResponse.json(request, { status: 201 })),
    http.get('*/api/ai/requests/:id', () => HttpResponse.json(request)),
    http.get(`*/api/workspaces/${slug}/projects/WEB/assignees`, () => HttpResponse.json([])),
  );
  const view = await open();
  act(() => {
    openThread(channelId, root.id);
  });
  await panel().findByText('Old reply');
  await view.user.click(await panel().findByRole('button', { name: 'Suggest tasks' }));
  const title = await screen.findByDisplayValue('Model title');
  await view.settled();
  expect(title).toBeVisible();
  modes.thread = 'broken';
  view.reconnect();
  await hiddenNow(title);
  expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  modes.thread = 'good';
  retry('thread');
  await waitFor(() => {
    expect(title).toBeVisible();
  });
}, 15_000);

it('hides the project of a task until the person has chosen it (UL-1128)', async () => {
  await post(`/api/workspaces/${slug}/projects`, { name: 'Site', key: 'SITE' });
  const view = await open();
  const { dialog } = await openWindow(view, 'Create task', 'feed');
  const select = within(dialog).getByRole('button', { name: 'Project' });
  expect(select).toHaveTextContent('WEB');
  modes.feed = 'broken';
  view.reconnect();
  await hiddenNow(select);
  modes.feed = 'good';
  retry('feed');
  await waitFor(() => {
    expect(select).toBeVisible();
  });
  await view.settled();
  await view.user.click(select);
  await view.user.click(await screen.findByRole('option', { name: /SITE/ }));
  modes.feed = 'broken';
  view.reconnect();
  await waitFor(() => {
    expect(within(dialog).getByRole('button', { name: 'Create task' })).toBeDisabled();
  });
  expect(select).toBeVisible();
  expect(select).toHaveTextContent('SITE');
}, 15_000);
