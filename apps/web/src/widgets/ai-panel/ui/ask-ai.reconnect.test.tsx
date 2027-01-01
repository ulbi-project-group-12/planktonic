import { act, fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_STATUS_EVENT, CHANNEL_REMOVED_EVENT } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import {
  ensureSocketSession,
  getAiRequestGetQueryKey,
  PAGE_CONFIRM_LIMIT_MS,
  resetConnectionStore,
  resetSocket,
} from '@/shared/api';
import { AI_REQUEST_MOCK_ID as ID, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import { getAskDraft, resetAskDrafts, updateAskDraft } from '../model/ask-drafts';
import { AskAi } from './ask-ai';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const KEY = 'ai-panel:team';
const EXCERPT = 'Excerpt of a private message';
const ANSWER = 'Answer written from it';
const QUESTION = 'Когда запуск?';
const HIDDEN = /The answer is hidden/;

type Handler = (...args: unknown[]) => void;

function emitter() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on(event: string, listener: Handler) {
      listeners.set(event, (listeners.get(event) ?? new Set<Handler>()).add(listener));
    },
    off(event: string, listener: Handler) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
}

const fakeSocket = () => ({
  ...emitter(),
  io: emitter(),
  active: true,
  connect: vi.fn(),
  disconnect: vi.fn(),
});

let socket: ReturnType<typeof fakeSocket>;
let reads: number;
let signals: AbortSignal[];
let style: HTMLStyleElement;
let respond: () => Response | Promise<Response>;

const readable = () => {
  const request = aiRequestMock('done');
  if (request.result) {
    request.result.text = `${ANSWER} [1]`;
    const [source] = request.result.citations;
    if (source?.state === 'AVAILABLE') source.text = EXCERPT;
  }
  return HttpResponse.json(request);
};
const failed = () => new HttpResponse(null, { status: 503 });

/** The panel among the app-wide listeners it lives with. */
function Page({ isOpen = true }: { isOpen?: boolean }) {
  useChannelAccessEvents();
  return isOpen ? <AskAi workspaceSlug="team" /> : null;
}

const emit = (event: string, payload?: unknown) => {
  act(() => {
    socket.emit(event, payload);
  });
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  window.sessionStorage.setItem(KEY, ID);
  resetAskDrafts();
  resetConnectionStore();
  resetSocket();
  socket = fakeSocket();
  vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Element.prototype.scrollIntoView = () => undefined;
  reads = 0;
  signals = [];
  // jsdom loads no Tailwind, and what is hidden is the whole point here.
  style = document.createElement('style');
  style.textContent = '.invisible { visibility: hidden } .visible { visibility: visible }';
  document.head.append(style);
  respond = readable;
  server.use(
    http.get('*/api/ai/requests/:requestId', ({ request }) => {
      reads += 1;
      signals.push(request.signal);
      return respond();
    }),
  );
  startTestSession();
  ensureSocketSession();
});

afterEach(() => {
  style.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const reconnect = async () => {
  emit('disconnect', 'transport close');
  emit('connect');
  await advance(100);
};
const unreachable = () => HttpResponse.error();
const silent = () => new Promise<never>(() => undefined);
const rateLimited = (retryAfterMs: number) => () =>
  HttpResponse.json(
    { statusCode: 429, code: 'request.rate_limited', message: '', retryAfterMs },
    { status: 429 },
  );

const notice = () => screen.queryByTestId('unconfirmed-notice');
const retryButton = () => within(screen.getByTestId('unconfirmed-notice')).getByRole('button');
/** What of the answer is in view. */
const inView = () =>
  [EXCERPT, ANSWER].filter((text) => {
    const found = screen.queryByText((_, element) =>
      [...(element?.childNodes ?? [])].some(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.includes(text),
      ),
    );
    return found !== null && getComputedStyle(found).visibility !== 'hidden';
  });
const ALL = [EXCERPT, ANSWER];

async function openAnswer() {
  const view = renderWithApi(<Page />);
  emit('connect');
  await screen.findByText(EXCERPT);
  await advance(100);
  expect(inView()).toEqual(ALL);
  return view;
}

describe('an AI answer after a reconnect (UL-1128)', () => {
  it.each([
    ['503', failed],
    ['no network', unreachable],
    ['429', rateLimited(5000)],
  ])('is hidden at once when its reread fails: %s', async (_name, answer) => {
    await openAnswer();
    const scroll = document.querySelector('[data-slot="ai-panel-scroll"]')!;
    respond = answer;
    await reconnect();

    expect(inView()).toEqual([]);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByText(QUESTION)).toBeVisible();
    expect(notice()).toHaveTextContent(/Can’t load the answer/);
    expect(screen.getByRole('status')).toHaveTextContent(/Can’t load the answer/);
    expect(screen.queryByText('The answer is ready')).not.toBeInTheDocument();

    // No live event brings it back, and the api is not asked for one.
    const before = reads;
    emit(AI_STATUS_EVENT, { requestId: ID, status: 'DONE', position: null, error: null });
    await advance(0);
    expect(inView()).toEqual([]);
    expect(reads).toBe(before);

    respond = readable;
    fireEvent.click(retryButton());
    await advance(100);
    expect(inView()).toEqual(ALL);
    expect(reads - before).toBe(1);
    expect(notice()).not.toBeInTheDocument();
    // In the same place: the box that scrolls has stayed.
    expect(document.querySelector('[data-slot="ai-panel-scroll"]')).toBe(scroll);
  });

  it('is hidden when nobody has answered within the limit, and comes back with an answer', async () => {
    await openAnswer();
    respond = silent;
    await reconnect();
    await advance(PAGE_CONFIRM_LIMIT_MS - 500);
    expect(inView()).toEqual(ALL);
    expect(notice()).not.toBeInTheDocument();
    await advance(500);
    expect(inView()).toEqual([]);
    expect(notice()).toHaveTextContent('Loading your question');

    respond = readable;
    fireEvent.click(retryButton());
    await advance(100);
    expect(inView()).toEqual(ALL);
  });

  it('does not change at all through a short loss with a good reread', async () => {
    await openAnswer();
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    await reconnect();
    await advance(PAGE_CONFIRM_LIMIT_MS + 1000);
    observer.disconnect();
    expect(changes).toEqual([]);
  });

  it('starts one read for every press of Retry and gives the one before it up', async () => {
    await openAnswer();
    respond = silent;
    await reconnect();
    await advance(PAGE_CONFIRM_LIMIT_MS);
    const before = reads;
    signals = [];
    for (let press = 0; press < 8; press += 1) {
      fireEvent.click(retryButton());
      await advance(0);
    }
    await advance(50);
    expect(reads - before).toBe(8);
    expect(signals.map(({ aborted }) => aborted)).toEqual([...Array<boolean>(7).fill(true), false]);
  });

  it('comes back by itself, in its place, after any number of failures', async () => {
    const { queryClient } = await openAnswer();
    respond = failed;
    await reconnect();
    const answer = document.querySelector('[data-slot="ai-answer"]');
    await advance(60_000);
    expect(inView()).toEqual([]);
    expect(notice()).toBeInTheDocument();
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(ID))).toBeDefined();
    respond = readable;
    await advance(16_000);
    expect(inView()).toEqual(ALL);
    expect(document.querySelector('[data-slot="ai-answer"]')).toBe(answer);
  });

  it('does not read before the wait of a 429 is over, but does on a press', async () => {
    await openAnswer();
    respond = rateLimited(60_000);
    await advance(61_000);
    const before = reads;
    expect(inView()).toEqual(ALL);
    await reconnect();
    await advance(PAGE_CONFIRM_LIMIT_MS + 1000);
    expect(reads).toBe(before);
    expect(inView()).toEqual([]);
    fireEvent.click(retryButton());
    await advance(100);
    expect(reads - before).toBe(1);
  });

  it('gives the focus back to its source, and from Retry to the state', async () => {
    await openAnswer();
    const source = screen.getByRole('link', { name: new RegExp(EXCERPT) });
    source.focus();
    respond = failed;
    await reconnect();
    // Chromium takes the focus from what is hidden, jsdom does not.
    source.blur();
    respond = readable;
    await advance(4000);
    expect(source).toHaveFocus();

    source.blur();
    respond = failed;
    await reconnect();
    respond = readable;
    retryButton().focus();
    fireEvent.click(retryButton());
    await advance(100);
    expect(screen.getByRole('status')).toHaveFocus();
  });

  it('stays hidden when the reader has lost its source meanwhile', async () => {
    const view = await openAnswer();
    respond = failed;
    await reconnect();
    respond = () => HttpResponse.json(aiRequestMock('hidden'));
    fireEvent.click(retryButton());
    await advance(100);
    expect(screen.getByText(HIDDEN)).toBeVisible();
    expect(notice()).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(EXCERPT);
    expect(
      JSON.stringify(view.queryClient.getQueryData(getAiRequestGetQueryKey(ID))),
    ).not.toContain(EXCERPT);
  });

  it('goes with a lost channel while it is hidden, and no failed read brings it back', async () => {
    await openAnswer();
    respond = failed;
    await reconnect();
    emit(CHANNEL_REMOVED_EVENT, { channelIds: ['0190a5c0-0000-7000-8000-0000000000ff'] });
    await advance(20_000);
    expect(document.body).not.toHaveTextContent(EXCERPT);
    respond = readable;
    await advance(16_000);
    expect(inView()).toEqual(ALL);
  });

  it.each([403, 404])(
    'shows nothing of it after a %i, until a later read succeeds',
    async (status) => {
      await openAnswer();
      respond = failed;
      await reconnect();
      respond = () =>
        HttpResponse.json(
          { statusCode: status, code: 'ai.request_not_found', message: '' },
          { status },
        );
      fireEvent.click(retryButton());
      await advance(100);
      expect(document.body).not.toHaveTextContent(EXCERPT);
      respond = failed;
      await reconnect();
      expect(document.body).not.toHaveTextContent(EXCERPT);
      respond = readable;
      await advance(16_000);
      // A question the api does not know is forgotten, as before.
      expect(inView()).toEqual(status === 403 ? ALL : []);
    },
  );

  it('keeps the typed question, and a hidden answer can be returned to', async () => {
    await openAnswer();
    updateAskDraft('team', { text: 'Half a question' });
    respond = failed;
    await reconnect();
    fireEvent.click(screen.getByRole('button', { name: 'New question' }));
    expect(screen.getByRole('textbox')).toHaveValue('Half a question');
    await reconnect();
    expect(screen.getByRole('textbox')).toHaveValue('Half a question');
    fireEvent.click(screen.getByRole('button', { name: 'Back to the earlier question' }));
    await advance(100);
    expect(inView()).toEqual([]);
    respond = readable;
    await advance(16_000);
    expect(inView()).toEqual(ALL);
    expect(getAskDraft('team').text).toBe('Half a question');
  });

  it('is hidden for a panel closed and opened again meanwhile', async () => {
    const view = await openAnswer();
    respond = silent;
    await reconnect();
    await advance(PAGE_CONFIRM_LIMIT_MS);
    view.rerender(<Page isOpen={false} />);
    view.rerender(<Page />);
    await advance(100);
    expect(inView()).toEqual([]);
    respond = readable;
    fireEvent.click(retryButton());
    await advance(100);
    expect(inView()).toEqual(ALL);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'is in view only when confirmed, in any order (seed %i)',
    async (seed) => {
      let random = seed * 7919;
      const below = (n: number) => {
        random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
        return (random >> 8) % n;
      };
      await openAnswer();
      updateAskDraft('team', { text: 'Half a question' });
      const answers = [readable, failed, unreachable, silent, rateLimited(3000)];
      /** Since when nothing has confirmed the answer; `null`: it is confirmed. */
      let doubtedAt: number | null = null;
      let hasFailed = false as boolean;
      // Counts the answers as the api gives them.
      let mode = readable as (typeof answers)[number];
      respond = () => {
        if (mode === readable) {
          doubtedAt = null;
          hasFailed = false;
        } else if (mode !== silent && doubtedAt !== null) hasFailed = true;
        return mode();
      };
      for (let step = 0; step < 40; step += 1) {
        const what = below(6);
        if (what <= 1) {
          mode = answers[below(5)]!;
          doubtedAt ??= Date.now();
          emit('disconnect', 'transport close');
          emit('connect');
        } else if (what === 2) {
          emit(AI_STATUS_EVENT, { requestId: ID, status: 'DONE', position: null, error: null });
        } else if (what === 3) {
          const button = notice() && retryButton();
          const before = reads;
          if (button) {
            fireEvent.click(button);
            await advance(20);
            expect(reads - before).toBe(1);
          }
        } else if (what === 4) mode = answers[below(5)]!;
        else await advance(below(6000));
        await advance(100);

        const isLate = doubtedAt !== null && Date.now() - doubtedAt >= PAGE_CONFIRM_LIMIT_MS + 200;
        const isFresh = doubtedAt === null || Date.now() - doubtedAt < PAGE_CONFIRM_LIMIT_MS - 200;
        if (hasFailed || isLate) expect(inView()).toEqual([]);
        else if (isFresh) expect(inView()).toEqual(ALL);
        expect(notice() === null).toBe(inView().length > 0);
        expect(getAskDraft('team').text).toBe('Half a question');
      }
      mode = readable;
      await reconnect();
      await advance(16_000);
      expect(inView()).toEqual(ALL);
    },
    30_000,
  );
});
