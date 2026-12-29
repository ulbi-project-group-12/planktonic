import { QueryObserver } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_DELTA_EVENT, AI_STATUS_EVENT, type AiStatus } from '@app/contracts';
import {
  ensureSocketSession,
  getAiRequestGetQueryKey,
  getConnectionState,
  resetConnectionStore,
  resetSocket,
  sessionStore,
  signIn,
} from '@/shared/api';
import { AI_REQUEST_MOCK_ID as ID, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { getAnswerPreview } from '../model/answer-preview';
import { resetAskDrafts } from '../model/ask-drafts';
import { storeRequestId } from '../model/stored-request';
import { AskAi } from './ask-ai';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const SLUG = 'team';
const KEY = `ai-panel:${SLUG}`;
const OTHER = `${ID.slice(0, -1)}2`;
const FINAL = 'The stored answer';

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

function fakeSocket() {
  return { ...emitter(), io: emitter(), active: true, connect: vi.fn(), disconnect: vi.fn() };
}

let socket: ReturnType<typeof fakeSocket>;
/** What `GET /ai/requests/:id` answers now, and how often it was asked. */
let stored: ReturnType<typeof aiRequestMock>;
let reads: number;

const store = (state: 'queued' | 'running' | 'done' | 'cancelled') => {
  stored = aiRequestMock(state);
  if (stored.result) stored.result.text = FINAL;
};
const render = () => renderWithApi(<AskAi workspaceSlug={SLUG} />);
const connect = () =>
  act(async () => {
    socket.emit('connect');
    await Promise.resolve();
  });
const drop = () => {
  act(() => {
    socket.emit('disconnect', 'transport close');
  });
};
const status = (next: AiStatus, requestId = ID) => {
  act(() => {
    socket.emit(AI_STATUS_EVENT, { requestId, status: next, position: null, error: null });
  });
};
const delta = (index: number, text: string, requestId = ID) => {
  act(() => {
    socket.emit(AI_DELTA_EVENT, { requestId, index, text });
  });
};
const connected = () =>
  waitFor(() => {
    expect(getConnectionState()).toBe('connected');
  });

async function openRunning() {
  store('running');
  window.sessionStorage.setItem(KEY, ID);
  const view = render();
  await connect();
  await screen.findByText('Preparing the answer');
  await connected();
  return view;
}

beforeEach(() => {
  window.sessionStorage.clear();
  resetAskDrafts();
  resetConnectionStore();
  resetSocket();
  socket = fakeSocket();
  vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Element.prototype.scrollIntoView = () => undefined;
  reads = 0;
  store('queued');
  server.use(
    http.post('*/api/ai/requests', () =>
      HttpResponse.json(aiRequestMock('queued'), { status: 201 }),
    ),
    http.get('*/api/ai/requests/:requestId', () => {
      reads += 1;
      return HttpResponse.json(stored);
    }),
  );
  startTestSession();
  ensureSocketSession();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function send() {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox'), 'What did we decide?');
  await user.click(screen.getByRole('button', { name: 'Send' }));
}

describe('AskAi over the socket', () => {
  it('shows the right state after the connection drops in the middle of an answer', async () => {
    render();
    await connect();
    await send();
    await screen.findByText('Position in the queue: 3');
    await connected();

    store('running');
    status('RUNNING');
    expect(await screen.findByText('Preparing the answer')).toBeInTheDocument();
    delta(0, 'Ship **on');
    delta(1, ' Friday');
    // As it is: no half Markdown, and nothing for a screen reader to repeat.
    const preview = screen.getByText('Ship **on Friday');
    expect(preview).toHaveAttribute('aria-live', 'off');
    expect(screen.getByRole('status')).not.toContainElement(preview);

    drop();
    expect(screen.queryByText(/Ship/)).not.toBeInTheDocument();
    expect(screen.getByText('Preparing the answer')).toBeInTheDocument();
    // Piece 2 and `DONE` are never heard.
    store('done');
    const before = reads;
    await connect();
    expect(screen.queryByText(/Ship/)).not.toBeInTheDocument();
    expect(await screen.findByText(FINAL)).toBeInTheDocument();
    expect(reads - before).toBe(1);
    await connected();
  });

  it('waits for the result when the answer is still being written after a drop', async () => {
    await openRunning();
    delta(0, 'Ship ');
    drop();
    await connect();
    await connected();
    delta(2, 'Friday');
    expect(screen.getByText('Preparing the answer')).toBeInTheDocument();
    expect(screen.queryByText(/Ship|Friday/)).not.toBeInTheDocument();

    store('done');
    status('DONE');
    expect(await screen.findByText(FINAL)).toBeInTheDocument();
  });

  it('keeps what came before the answer to the send', async () => {
    const post = holdAnswer(() => HttpResponse.json(aiRequestMock('queued'), { status: 201 }));
    server.use(http.post('*/api/ai/requests', post.handler));
    render();
    await connect();
    await send();
    await post.asked;
    store('running');
    status('RUNNING');
    delta(0, 'Early ');
    delta(0, 'Of another tab', OTHER);
    act(() => {
      post.answer();
    });
    // `RUNNING` came before the request was known here, so its state is read.
    expect(await screen.findByText('Early')).toBeInTheDocument();
    delta(1, 'bird');
    expect(screen.getByText('Early bird')).toBeInTheDocument();
    expect(getAnswerPreview(OTHER)).toBeNull();
  });

  it('does not continue the early pieces after a drop during the send', async () => {
    const post = holdAnswer(() => HttpResponse.json(aiRequestMock('queued'), { status: 201 }));
    server.use(http.post('*/api/ai/requests', post.handler));
    render();
    await connect();
    await send();
    await post.asked;
    store('running');
    delta(0, 'Old run');
    drop();
    await connect();
    delta(1, ' and a new one');
    expect(getAnswerPreview(ID)).toBeNull();
    act(() => {
      post.answer();
    });
    await screen.findByText('Preparing the answer');
  });

  it('drops the old text when a read finds the question back in the queue', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    delta(0, 'Old ');
    delta(1, 'run');
    // `QUEUED` got lost; the next read finds it.
    store('queued');
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    await screen.findByText('Position in the queue: 3');
    status('RUNNING');
    expect(await screen.findByText('Preparing the answer')).toBeInTheDocument();
    expect(screen.queryByText('Old run')).not.toBeInTheDocument();
    delta(0, 'New');
    expect(screen.getByText('New')).toBeInTheDocument();
  });

  it('keeps the text through an ordinary read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    delta(0, 'Ship ');
    const before = reads;
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(reads).toBe(before + 1);
    delta(1, 'it');
    expect(screen.getByText('Ship it')).toBeInTheDocument();
  });

  it.each([
    ['answers', () => HttpResponse.json(aiRequestMock('running'))],
    ['fails', () => new HttpResponse(null, { status: 503 })],
  ])(
    'keeps the pause of the new question when a read of the old one %s late',
    async (_how, respond) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const old = holdAnswer(respond);
      let newReads = 0;
      server.use(
        http.get(`*/api/ai/requests/${ID}`, old.handler),
        http.get(`*/api/ai/requests/${OTHER}`, () => {
          newReads += 1;
          return new HttpResponse(null, { status: 503 });
        }),
      );
      window.sessionStorage.setItem(KEY, ID);
      const { queryClient } = render();
      await connect();
      await old.asked;
      // Somebody else still looks at the old one, so its read is not aborted.
      const queryKey = getAiRequestGetQueryKey(ID);
      const stop = new QueryObserver(queryClient, { queryKey, enabled: false }).subscribe(() => {});
      act(() => {
        storeRequestId(SLUG, OTHER);
      });
      await waitFor(() => {
        expect(newReads).toBe(1);
      });
      act(() => {
        old.answer();
      });
      await waitFor(() => {
        expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('idle');
      });
      // 3 s after a failure, not the 30 s of a question that is fine.
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(newReads).toBe(2);
      stop();
    },
  );

  it('drops the early pieces when the send fails', async () => {
    const post = holdAnswer(() => HttpResponse.error());
    server.use(http.post('*/api/ai/requests', post.handler));
    render();
    await connect();
    await send();
    await post.asked;
    delta(0, 'Early');
    expect(getAnswerPreview(ID)).toBe('Early');
    act(() => {
      post.answer();
    });
    await screen.findByRole('alert');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  it('is not changed by the events of another request', async () => {
    await openRunning();
    delta(0, 'Mine');
    status('DONE', OTHER);
    delta(0, 'Theirs', OTHER);
    expect(screen.getByText('Mine')).toBeInTheDocument();
    expect(screen.queryByText('Theirs')).not.toBeInTheDocument();
  });

  it('does not poll while connected, but does not trust the events for ever either', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    const before = reads;
    await act(() => vi.advanceTimersByTimeAsync(28_000));
    expect(reads).toBe(before);
    // `DONE` got lost.
    store('done');
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(reads).toBe(before + 1);
    expect(await screen.findByText(FINAL)).toBeInTheDocument();
  });

  it('polls without the socket, and more slowly once the wait is long', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    drop();
    let before = reads;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(reads - before).toBeGreaterThanOrEqual(8);

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    before = reads;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads - before).toBeGreaterThanOrEqual(5);
    expect(reads - before).toBeLessThanOrEqual(7);
  });

  it('reads again soon when the read of the result fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    store('done');
    server.use(
      http.get('*/api/ai/requests/:requestId', () => new HttpResponse(null, { status: 503 }), {
        once: true,
      }),
    );
    status('DONE');
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(await screen.findByText(FINAL)).toBeInTheDocument();
  });

  it('takes back "can’t load" when an event comes, and says it again in silence', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    delta(0, 'Ship ');
    status('DONE');
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(screen.getByText(/Can’t load the answer/)).toBeInTheDocument();

    delta(0, 'Theirs', OTHER);
    status('RUNNING', OTHER);
    expect(screen.getByText(/Can’t load the answer/)).toBeInTheDocument();
    delta(1, 'on');
    expect(screen.queryByText(/Can’t load the answer/)).not.toBeInTheDocument();
    expect(screen.getByText('Ship on')).toBeInTheDocument();

    // Reads go on failing, but pieces come between them.
    let before = reads;
    for (let index = 2; index < 14; index += 1) {
      await act(() => vi.advanceTimersByTimeAsync(5000));
      delta(index, '.');
      expect(screen.queryByText(/Can’t load the answer/)).not.toBeInTheDocument();
    }
    // Still slowed down: the event is no answer to the reads.
    expect(reads - before).toBeGreaterThanOrEqual(3);
    expect(reads - before).toBeLessThanOrEqual(5);

    before = reads;
    await act(() => vi.advanceTimersByTimeAsync(48_000));
    expect(reads - before).toBeGreaterThanOrEqual(3);
    expect(screen.getByText(/Can’t load the answer/)).toBeInTheDocument();
  });

  it('keeps the wait of a 429 when an event comes meanwhile', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return HttpResponse.json(
          { statusCode: 429, code: 'request.rate_limited', message: '', retryAfterMs: 60_000 },
          { status: 429 },
        );
      }),
    );
    drop();
    await connect();
    await connected();
    const before = reads;
    status('RUNNING');
    await act(() => vi.advanceTimersByTimeAsync(50_000));
    expect(reads).toBe(before);
  });

  it('does not take replaced reads for failed ones', async () => {
    await openRunning();
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return new Promise<never>(() => {});
      }),
    );
    const before = reads;
    // Every `connect` replaces the read of the one before it.
    for (let times = 1; times <= 5; times += 1) {
      drop();
      await connect();
      await waitFor(() => {
        expect(reads).toBe(before + times);
      });
    }
    expect(screen.queryByText(/Can’t load the answer/)).not.toBeInTheDocument();
  });

  it('does not read for an event before the wait of a 429 is over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openRunning();
    server.use(
      http.get(
        '*/api/ai/requests/:requestId',
        () =>
          HttpResponse.json(
            { statusCode: 429, code: 'request.rate_limited', message: '', retryAfterMs: 60_000 },
            { status: 429 },
          ),
        { once: true },
      ),
    );
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    const before = reads;
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    store('done');
    status('DONE');
    drop();
    await connect();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads).toBe(before);
    // Neither the event nor the reconnect starts the wait anew.
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(reads).toBe(before + 1);
    expect(await screen.findByText(FINAL)).toBeInTheDocument();
  });

  it('shows a cancelled question as cancelled, whatever comes late', async () => {
    server.use(
      http.post('*/api/ai/requests/:requestId/cancel', () => {
        store('cancelled');
        return HttpResponse.json(stored);
      }),
    );
    await openRunning();
    delta(0, 'Half');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('The question was cancelled')).toBeInTheDocument();
    delta(1, ' an answer');
    status('RUNNING');
    expect(screen.queryByText(/Half/)).not.toBeInTheDocument();
    expect(getAnswerPreview(ID)).toBeNull();
    expect(screen.getByText('The question was cancelled')).toBeInTheDocument();
  });

  it('is right after the panel was closed meanwhile, without half a text', async () => {
    const first = await openRunning();
    delta(0, 'Half');
    first.unmount();
    delta(1, ' an');

    const again = renderWithApi(<AskAi workspaceSlug={SLUG} />, {
      queryClient: first.queryClient,
    });
    delta(2, ' answer');
    expect(screen.getByText('Preparing the answer')).toBeInTheDocument();
    expect(screen.queryByText(/Half|answer$/, { selector: 'p[data-slot]' })).toBeNull();
    again.unmount();

    // It ended while nobody listened: the cached state is seconds old and still wrong.
    store('done');
    renderWithApi(<AskAi workspaceSlug={SLUG} />, { queryClient: first.queryClient });
    expect(await screen.findByText(FINAL)).toBeInTheDocument();
  });

  it('shows nothing of the answer to the account that signs in next', async () => {
    const { queryClient } = await openRunning();
    delta(0, 'Secret of A');
    await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn: true }));
    expect(getAnswerPreview(ID)).toBeNull();
    // A late event of the first account.
    status('RUNNING');
    delta(1, ' and more');
    delta(0, 'Secret of A');
    expect(screen.queryByText(/Secret/)).not.toBeInTheDocument();
    expect(getAnswerPreview(ID)).toBeNull();
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(ID))).toBeUndefined();
  });

  it('follows the questions of an account that replaced another without a sign-out', async () => {
    render();
    await connect();
    await act(() => signIn({ email: 'bob@example.com', password: 'password-123' }));
    expect(sessionStore.getState().accessToken).toBeDefined();
    await connect();
    await send();
    await screen.findByText('Position in the queue: 3');
    await connected();
    status('RUNNING');
    delta(0, 'For B');
    expect(await screen.findByText('For B')).toBeInTheDocument();
  });
});
