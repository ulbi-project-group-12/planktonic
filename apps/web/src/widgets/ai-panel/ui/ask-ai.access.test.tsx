import { focusManager, onlineManager, type QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  AI_DELTA_EVENT,
  AI_STATUS_EVENT,
  CHANNEL_REMOVED_EVENT,
  PROJECT_ADDED_EVENT,
  PROJECT_REMOVED_EVENT,
} from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import {
  ensureSocketSession,
  getAiRequestGetQueryKey,
  resetConnectionStore,
  resetSocket,
} from '@/shared/api';
import { AI_REQUEST_MOCK_ID as ID, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { resetAskDrafts } from '../model/ask-drafts';
import { AskAi } from './ask-ai';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const KEY = 'ai-panel:team';
const EXCERPT = 'Excerpt of a private message';
const ANSWER = 'Answer written from it';
const LOADING = 'Loading your question';
const UNREACHABLE = /Can’t load the answer/;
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
const hidden = () => HttpResponse.json(aiRequestMock('hidden'));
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
/** The cache tells the page in the next tick: long before any answer of the api. */
const lose = async (what: 'channel' | 'project') => {
  losses[what]();
  await advance(0);
};
const losses = {
  channel: () => {
    // Not a channel the answer cites: the api hides an answer for sources it does not name too.
    emit(CHANNEL_REMOVED_EVENT, { channelIds: ['0190a5c0-0000-7000-8000-0000000000ff'] });
  },
  project: () => {
    emit(PROJECT_REMOVED_EVENT, { workspaceSlug: 'team', projectKey: 'OPS' });
  },
};
const lossNames = ['channel', 'project'] as const;

const secrets = () => [EXCERPT, ANSWER].filter((text) => document.body.textContent.includes(text));
const inCache = (queryClient: QueryClient) =>
  JSON.stringify(queryClient.getQueryData(getAiRequestGetQueryKey(ID)) ?? null).includes(EXCERPT);
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function openAnswer() {
  const view = renderWithApi(<Page />);
  emit('connect');
  await screen.findByText(EXCERPT);
  await advance(100);
  return view;
}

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
  respond = readable;
  server.use(
    http.get('*/api/ai/requests/:requestId', () => {
      reads += 1;
      return respond();
    }),
  );
  startTestSession();
  ensureSocketSession();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AskAi when access is lost', () => {
  it.each(lossNames)('takes a finished answer away at once: a %s', async (what) => {
    await openAnswer();
    const before = reads;
    const read = holdAnswer(hidden);
    respond = read.handler;
    await lose(what);
    // Before any answer of the api, and without a claim about it.
    expect(secrets()).toEqual([]);
    expect(screen.queryByText(HIDDEN)).not.toBeInTheDocument();
    expect(screen.getByText(LOADING)).toBeInTheDocument();

    read.answer();
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    expect(reads - before).toBe(1);
  });

  it('shows the answer again when the api still gives it', async () => {
    await openAnswer();
    const read = holdAnswer(readable);
    respond = read.handler;
    await lose('channel');
    expect(secrets()).toEqual([]);
    read.answer();
    expect(await screen.findByText(EXCERPT)).toBeInTheDocument();
  });

  it.each(lossNames)('stays without the text while reads fail, and goes on: a %s', async (what) => {
    await openAnswer();
    respond = failed;
    await lose(what);
    await advance(20_000);
    expect(secrets()).toEqual([]);
    expect(screen.getByText(UNREACHABLE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Forget' })).toBeEnabled();
    // Ever more slowly.
    const before = reads;
    await advance(60_000);
    expect(reads - before).toBeLessThanOrEqual(5);

    respond = readable;
    await advance(16_000);
    expect(await screen.findByText(EXCERPT)).toBeInTheDocument();
  });

  it.each(lossNames)('never shows a read asked before the loss: a %s', async (what) => {
    const early = holdAnswer(readable);
    respond = early.handler;
    const view = renderWithApi(<Page />);
    emit('connect');
    await early.asked;
    respond = hidden;
    await lose(what);
    early.answer();
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    await advance(100);
    expect(secrets()).toEqual([]);
    expect(inCache(view.queryClient)).toBe(false);
  });

  it('never shows an earlier repeated read, nor what it had replaced', async () => {
    const view = await openAnswer();
    const early = holdAnswer(readable);
    respond = early.handler;
    void view.queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(ID) });
    await early.asked;
    const late = holdAnswer(hidden);
    respond = late.handler;
    await lose('channel');
    await late.asked;
    early.answer();
    await advance(500);
    expect(secrets()).toEqual([]);
    late.answer();
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
  });

  it('does not read before the wait of a 429 is over', async () => {
    const view = await openAnswer();
    respond = () =>
      HttpResponse.json(
        { statusCode: 429, code: 'request.rate_limited', message: '', retryAfterMs: 60_000 },
        { status: 429 },
      );
    void view.queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(ID) });
    await advance(100);
    const before = reads;
    respond = hidden;
    await lose('channel');
    expect(secrets()).toEqual([]);
    emit('disconnect', 'transport close');
    emit('connect');
    await advance(50_000);
    expect(reads).toBe(before);
    await advance(11_000);
    expect(reads).toBe(before + 1);
    expect(screen.getByText(HIDDEN)).toBeInTheDocument();
  });

  it.each([
    ['at once', hidden],
    ['slowly', () => new Promise<never>(() => undefined)],
    ['with a failure', failed],
  ])('keeps nothing for a closed panel, the read answers %s', async (_name, answer) => {
    const view = await openAnswer();
    view.rerender(<Page isOpen={false} />);
    respond = answer;
    await lose('channel');
    expect(inCache(view.queryClient)).toBe(false);
    view.rerender(<Page />);
    expect(secrets()).toEqual([]);
    await advance(600);
    expect(secrets()).toEqual([]);
  });

  it('takes the focus from a source to the state', async () => {
    await openAnswer();
    respond = hidden;
    act(() => {
      screen.getAllByRole('link')[0]?.focus();
    });
    await lose('channel');
    expect(screen.getByRole('status')).toHaveFocus();
  });

  it('hides an answer whose own read is refused', async () => {
    const view = await openAnswer();
    respond = () =>
      HttpResponse.json({ statusCode: 403, code: 'auth.forbidden', message: '' }, { status: 403 });
    await act(() => view.queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(ID) }));
    expect(secrets()).toEqual([]);
    expect(inCache(view.queryClient)).toBe(false);
  });

  it('does not take the answer from the reply to the send', async () => {
    const post = holdAnswer(readable);
    server.use(http.post('*/api/ai/requests', post.handler));
    window.sessionStorage.clear();
    renderWithApi(<Page />);
    emit('connect');
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(screen.getByRole('textbox'), 'What was decided?');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await post.asked;
    respond = hidden;
    await lose('channel');
    post.answer();
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    expect(secrets()).toEqual([]);
  });
});

describe('AskAi while an answer is being written', () => {
  it.each(lossNames)('lets go of the text so far: a %s', async (what) => {
    respond = () => HttpResponse.json(aiRequestMock('running'));
    renderWithApi(<Page />);
    emit('connect');
    await screen.findByText('Preparing the answer');
    const piece = (index: number, text: string) => {
      emit(AI_DELTA_EVENT, { requestId: ID, index, text });
    };
    piece(0, 'Secret ');
    piece(1, 'one');
    expect(screen.getByText('Secret one')).toBeInTheDocument();

    await lose(what);
    expect(document.body).not.toHaveTextContent('Secret');
    piece(2, ' and two');
    expect(document.body).not.toHaveTextContent(/Secret|and two/);
    expect(screen.getByText('Preparing the answer')).toBeInTheDocument();
    // A new run is written from what may be read now.
    piece(0, 'Anew');
    expect(screen.getByText('Anew')).toBeInTheDocument();
  });
});

describe('AskAi after missed events', () => {
  const reconnect = () => {
    emit('disconnect', 'transport close');
    emit('connect');
  };

  it('keeps a finished answer on screen and reads it again', async () => {
    await openAnswer();
    const read = holdAnswer(hidden);
    respond = read.handler;
    const before = reads;
    reconnect();
    await read.asked;
    // As the feed and the notification center do: the connection drops far more often than access.
    expect(secrets()).toEqual([EXCERPT, ANSWER]);
    read.answer();
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    expect(secrets()).toEqual([]);
    expect(reads - before).toBe(1);
  });

  it('asks again until the api answers', async () => {
    await openAnswer();
    respond = failed;
    reconnect();
    await advance(1000);
    // Out of view meanwhile (`ask-ai.reconnect.test.tsx`).
    expect(screen.getByText(EXCERPT).closest('.invisible')).not.toBeNull();
    respond = hidden;
    await advance(4000);
    expect(screen.getByText(HIDDEN)).toBeInTheDocument();
    // Known now: back to the calm pace.
    const before = reads;
    await advance(55_000);
    expect(reads).toBe(before);
  });

  it.each([
    ['fails', failed],
    [
      'asks to wait',
      () =>
        HttpResponse.json(
          { statusCode: 429, code: 'request.rate_limited', message: '', retryAfterMs: 5000 },
          { status: 429 },
        ),
    ],
  ])('lets go of the answer once the api %s three times in a row', async (_name, answer) => {
    const view = await openAnswer();
    respond = answer;
    const before = reads;
    // No event was missed here: the read of every minute fails.
    for (let ms = 0; reads - before < 2; ms += 500) {
      expect(ms).toBeLessThan(80_000);
      await advance(500);
    }
    expect(secrets()).toEqual([EXCERPT, ANSWER]);
    await advance(16_000);
    expect(secrets()).toEqual([]);
    expect(inCache(view.queryClient)).toBe(false);
    expect(screen.getByText(UNREACHABLE)).toBeInTheDocument();
    // Neither a late event nor a read that is replaced puts it back.
    respond = () => new Promise<never>(() => undefined);
    void view.queryClient.refetchQueries({ queryKey: getAiRequestGetQueryKey(ID) });
    await advance(0);
    emit(AI_STATUS_EVENT, { requestId: ID, status: 'DONE', position: null, error: null });
    reconnect();
    await advance(100);
    expect(secrets()).toEqual([]);

    respond = readable;
    reconnect();
    await advance(16_000);
    expect(secrets()).toEqual([EXCERPT, ANSWER]);
  });

  it('keeps no answer in doubt for the next visit', async () => {
    const view = await openAnswer();
    respond = failed;
    reconnect();
    await advance(500);
    expect(inCache(view.queryClient)).toBe(true);
    view.rerender(<Page isOpen={false} />);
    expect(inCache(view.queryClient)).toBe(false);
  });

  it('keeps nothing for a closed panel', async () => {
    const view = await openAnswer();
    view.rerender(<Page isOpen={false} />);
    respond = failed;
    reconnect();
    await advance(100);
    view.rerender(<Page />);
    await advance(600);
    expect(secrets()).toEqual([]);
  });

  it('asks the api about a removal from before the membership of now', async () => {
    await openAnswer();
    const project = { workspaceSlug: 'team', projectKey: 'OPS' };
    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-02T00:00:00.000Z' });
    await advance(100);
    const before = reads;
    respond = hidden;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-01T00:00:00.000Z' });
    expect(secrets()).toEqual([EXCERPT, ANSWER]);
    await waitFor(() => {
      expect(reads - before).toBe(1);
    });
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
  });
});

describe('AskAi when the event itself gets lost', () => {
  it('reads a finished answer on screen every minute, and nothing moves', async () => {
    await openAnswer();
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    const before = reads;
    await advance(50_000);
    expect(reads).toBe(before);
    await advance(75_000);
    expect(reads - before).toBe(2);
    expect(changes).toEqual([]);
    observer.disconnect();

    respond = hidden;
    await advance(61_000);
    expect(secrets()).toEqual([]);
    expect(screen.getByText(HIDDEN)).toBeInTheDocument();
  });

  it('does not read in a hidden tab, but does on the way back', async () => {
    await openAnswer();
    onTestFinished(() => {
      focusManager.setFocused(undefined);
    });
    const before = reads;
    focusManager.setFocused(false);
    await advance(200_000);
    expect(reads).toBe(before);
    respond = hidden;
    act(() => {
      focusManager.setFocused(true);
    });
    await advance(100);
    expect(secrets()).toEqual([]);
  });

  it('does not read a question that ended without an answer', async () => {
    respond = () => HttpResponse.json(aiRequestMock('cancelled'));
    renderWithApi(<Page />);
    emit('connect');
    await screen.findByText('The question was cancelled');
    await advance(100);
    const before = reads;
    await advance(200_000);
    expect(reads).toBe(before);
  });

  it('does not read for a closed panel', async () => {
    const view = await openAnswer();
    view.rerender(<Page isOpen={false} />);
    const before = reads;
    await advance(200_000);
    expect(reads).toBe(before);
  });

  const networkBlink = async () => {
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await advance(100);
  };

  it('reads again when the network is back', async () => {
    await openAnswer();
    await advance(40_000);
    const before = reads;
    respond = hidden;
    await networkBlink();
    expect(reads - before).toBe(1);
    expect(secrets()).toEqual([]);
  });

  it('leaves the pause of a 429 alone', async () => {
    await openAnswer();
    onTestFinished(() => {
      focusManager.setFocused(undefined);
    });
    respond = () =>
      HttpResponse.json(
        { statusCode: 429, code: 'request.rate_limited', message: '', retryAfterMs: 150_000 },
        { status: 429 },
      );
    const before = reads;
    await advance(61_000);
    expect(reads - before).toBe(1);
    await advance(100_000);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await networkBlink();
    await advance(39_000);
    expect(reads - before).toBe(1);
    await advance(12_000);
    expect(reads - before).toBe(2);
  });
});

interface World {
  isReadable: boolean;
  isLossHeard: boolean;
  isOpen: boolean;
  isConnected: boolean;
  mode: 'fast' | 'slow' | 'failing';
}

it('shows nothing the api hides, in any order of events', { timeout: 60_000 }, async () => {
  // A fixed seed (mulberry32): a failure is the same on every run.
  let seed = 403;
  const random = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };

  for (let round = 0; round < 12; round += 1) {
    const now: World = {
      isReadable: true,
      isLossHeard: false,
      isOpen: true,
      isConnected: true,
      mode: 'fast',
    };
    const answer = async () => {
      // The api checks the access when it is asked, and the answer may take its time.
      const result = now.isReadable ? readable : hidden;
      const { mode } = now;
      if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, 700));
      return mode === 'failing' ? failed() : result();
    };
    respond = answer;
    window.sessionStorage.setItem(KEY, ID);
    const view = await openAnswer();
    const log: string[] = [];
    const steps: Record<string, () => unknown> = {
      lose: async () => {
        now.isReadable = false;
        if (!now.isConnected) return;
        now.isLossHeard = true;
        await lose(lossNames[random(2)] ?? 'channel');
        expect(secrets(), log.join(' ')).toEqual([]);
      },
      'lose without an event': () => (now.isReadable = false),
      'lose another': async () => {
        if (now.isConnected) await lose('channel');
      },
      disconnect: () => {
        now.isConnected = false;
        emit('disconnect', 'transport close');
      },
      connect: () => {
        now.isConnected = true;
        emit('connect');
      },
      'open or close': () => {
        now.isOpen = !now.isOpen;
        view.rerender(<Page isOpen={now.isOpen} />);
      },
      read: () => {
        void view.queryClient.invalidateQueries({ queryKey: getAiRequestGetQueryKey(ID) });
      },
      fast: () => (now.mode = 'fast'),
      slow: () => (now.mode = 'slow'),
      failing: () => (now.mode = 'failing'),
    };
    const names = Object.keys(steps);
    for (let step = 0; step < 8; step += 1) {
      const name = names[random(names.length)] ?? 'read';
      log.push(name);
      await steps[name]?.();
      // What the api refused, known here from an event, never comes back in between either.
      const known = now.isLossHeard && now.isConnected;
      await advance([0, 50, 800][random(3)] ?? 0);
      if (known && !log.includes('disconnect')) {
        expect(secrets(), `${String(round)}: ${log.join(' ')}`).toEqual([]);
      }
    }

    // At rest: the connection is there, the panel is open and the api answers.
    now.mode = 'fast';
    if (!now.isConnected) await steps.connect?.();
    if (!now.isOpen) view.rerender(<Page />);
    await advance(76_000);
    expect(secrets(), `${String(round)}: ${log.join(' ')}`).toEqual(
      now.isReadable ? [EXCERPT, ANSWER] : [],
    );
    cleanup();
  }
});
