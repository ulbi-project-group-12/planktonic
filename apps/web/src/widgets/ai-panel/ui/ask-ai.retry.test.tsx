import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_DELTA_EVENT, errorMessage, type AiRequestErrorCode } from '@app/contracts';
import {
  ensureSocketSession,
  resetConnectionStore,
  resetSocket,
  signOut,
  type AiRequest,
} from '@/shared/api';
import { AI_REQUEST_MOCK_ID, aiQuotaExhaustedMock, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { holdAnswer, renderWithApi, startTestSession } from '@/shared/lib/testing';
import { getAnswerPreview } from '../model/answer-preview';
import { getAskDraft, resetAskDrafts, updateAskDraft } from '../model/ask-drafts';
import { startRateLimitWait } from '../model/rate-limit-wait';
import { readStoredRequestId, storeRequestId } from '../model/stored-request';
import { useAiQuestion } from '../model/use-ai-question';
import { AskAi } from './ask-ai';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const SLUG = 'team';
const id = (suffix: string) => AI_REQUEST_MOCK_ID.slice(0, -1) + suffix;
const A = id('a');
const B = id('b');
const NEW = id('c');

/** What `GET /ai/requests/:id` knows. */
let requests: Record<string, AiRequest>;
/** The bodies of the POSTs, in the order they came. */
let posts: { kind: string; scope: unknown; question: string | null; clientRequestId: string }[];
/** How the next POSTs answer. */
let respond: () => Response | Promise<Response>;
let listeners: Map<string, (payload: unknown) => void>;

const failed = (
  requestId: string,
  code: AiRequestErrorCode = 'ai.provider_timeout',
): AiRequest => ({
  ...aiRequestMock('error'),
  id: requestId,
  kind: 'QA',
  scope: { type: 'WORKSPACE', workspaceSlug: SLUG },
  question: `Question ${requestId.slice(-1)}`,
  error: { code, message: errorMessage(code) },
});

const accepted = () => {
  requests[NEW] = { ...aiRequestMock('queued'), id: NEW };
  return HttpResponse.json(requests[NEW], { status: 201 });
};
const lost = () => HttpResponse.error();
const rateLimited = (retryAfterMs: number) => () =>
  HttpResponse.json(
    { statusCode: 429, code: 'request.rate_limited', message: 'Slow down', retryAfterMs },
    { status: 429 },
  );

const render = (slug = SLUG) => renderWithApi(<AskAi workspaceSlug={slug} />);
let asked: ReturnType<typeof useAiQuestion> | undefined;
/** The model without the view, to call a `retry` that the screen no longer offers. */
function Probe() {
  const ai = useAiQuestion(SLUG);
  useEffect(() => {
    asked = ai;
  });
  return null;
}

/** What the question has come to; a failed one has a second status, for the wait of its Retry. */
const stateStatus = () => screen.getAllByRole('status')[0];
const retryButton = () => screen.queryByRole('button', { name: /Retry/ });
const newQuestion = () => screen.getByRole('button', { name: 'New question' });

async function open(request: AiRequest = failed(A)) {
  requests[request.id] = request;
  storeRequestId(SLUG, request.id);
  const view = render();
  await waitFor(() => {
    expect(stateStatus()).toHaveTextContent(/assistant|provider/i);
  });
  return view;
}

async function retry(user = userEvent.setup()) {
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  return user;
}

describe('AskAi: asking a failed question again', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    resetConnectionStore();
    resetSocket();
    listeners = new Map();
    const socket = {
      on: (event: string, listener: (payload: unknown) => void) => listeners.set(event, listener),
      off: () => undefined,
      io: { on: () => undefined, off: () => undefined },
      active: true,
      connect: () => undefined,
      disconnect: () => undefined,
    };
    vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    Element.prototype.scrollIntoView = () => undefined;
    requests = {};
    posts = [];
    respond = accepted;
    asked = undefined;
    server.use(
      http.post('*/api/ai/requests', async ({ request }) => {
        posts.push((await request.json()) as (typeof posts)[number]);
        return respond();
      }),
      http.get('*/api/ai/requests/:requestId', ({ params }) => {
        const found = requests[String(params.requestId)];
        return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
      }),
    );
    startTestSession();
    ensureSocketSession();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    onlineManager.setOnline(true);
  });

  it('asks the same question and scope as a new request and follows it', async () => {
    await open();
    await retry();
    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(posts).toEqual([
      {
        kind: 'QA',
        scope: { type: 'WORKSPACE', workspaceSlug: SLUG },
        question: 'Question a',
        clientRequestId: expect.stringMatching(/^[\da-f-]{36}$/) as string,
      },
    ]);
    expect(readStoredRequestId(SLUG)).toBe(NEW);
    expect(stateStatus()).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^Back to/ })).not.toBeInTheDocument();
    expect(getAskDraft(SLUG).retryKeys).toEqual({});
  });

  it('sends a retried catch-up with its kind, scope and position and no question', async () => {
    const scope = { type: 'CHANNEL', workspaceSlug: SLUG, channelId: id('d') } as const;
    await open({ ...failed(A), kind: 'CATCHUP', scope, question: null, afterSeq: '120' });
    await retry();
    await screen.findByText('Position in the queue: 3');
    expect(posts[0]).toMatchObject({ kind: 'CATCHUP', scope, question: null, afterSeq: '120' });
  });

  it.each(['ai.disabled', 'ai.provider_unauthorized', 'ai.provider_model_not_found'] as const)(
    'offers no Retry for %s',
    async (code) => {
      await open(failed(A, code));
      expect(await screen.findByRole('button', { name: 'New question' })).toBeInTheDocument();
      expect(retryButton()).not.toBeInTheDocument();
    },
  );

  it.each([
    ['queued', 'Your question is in the queue'],
    ['running', 'Preparing the answer'],
    ['cancelled', 'The question was cancelled'],
    ['done', 'The answer is ready'],
  ] as const)('offers no Retry outside a failure (%s)', async (state, text) => {
    requests[A] = { ...aiRequestMock(state), id: A };
    storeRequestId(SLUG, A);
    render();
    // "New question" is there before the request is read, so it says nothing of the state.
    await screen.findByText(text);
    expect(retryButton()).not.toBeInTheDocument();
  });

  it('sends one POST for a double press, also after the panel is reopened', async () => {
    const held = holdAnswer(accepted);
    server.use(http.post('*/api/ai/requests', held.handler));
    let sent = 0;
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST') sent += 1;
    });
    const view = await open();
    await userEvent.dblClick(screen.getByRole('button', { name: 'Retry' }));
    await held.asked;
    expect(newQuestion()).toBeDisabled();
    view.unmount();
    renderWithApi(<AskAi workspaceSlug={SLUG} />, { queryClient: view.queryClient });
    const button = await screen.findByRole('button', { name: /Retry|Loading/ });
    expect(button).toBeDisabled();
    act(() => {
      held.answer();
    });
    await screen.findByText('Position in the queue: 3');
    expect(sent).toBe(1);
    server.events.removeAllListeners();
  });

  it('keeps the key of a lost answer and sends nothing by itself', async () => {
    respond = lost;
    await open();
    const user = await retry();
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t send the question');
    expect(posts).toHaveLength(1);
    respond = accepted;
    await retry(user);
    await screen.findByText('Position in the queue: 3');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.clientRequestId).toBe(posts[0]?.clientRequestId);
  });

  it('says so at once when offline', async () => {
    respond = lost;
    await open();
    act(() => {
      onlineManager.setOnline(false);
    });
    await retry();
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t send the question');
    expect(posts).toHaveLength(1);
  });

  it('gives two failed requests two keys, and each keeps its own', async () => {
    respond = lost;
    requests[B] = { ...failed(B), kind: 'CATCHUP', question: null };
    // Nothing is known of the first one yet, so "New question" would keep it: here both are stored.
    await open({ ...failed(A), kind: 'CATCHUP', question: null });
    const user = userEvent.setup();
    await retry(user);
    await screen.findByRole('alert');
    act(() => {
      storeRequestId(SLUG, B);
    });
    // Once the second one is read, nothing of the first one's refusal shows on it.
    await waitFor(() => {
      expect(stateStatus()).toHaveTextContent(/provider/i);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByRole('alert');
    act(() => {
      storeRequestId(SLUG, A);
    });
    await retry(user);
    await waitFor(() => {
      expect(posts).toHaveLength(3);
    });
    expect(posts[1]?.clientRequestId).not.toBe(posts[0]?.clientRequestId);
    expect(posts[2]?.clientRequestId).toBe(posts[0]?.clientRequestId);
  });

  it('shows a server failure once and does not send again', async () => {
    respond = () =>
      HttpResponse.json(
        { statusCode: 503, code: 'service.unavailable', message: 'Unavailable' },
        { status: 503 },
      );
    await open();
    await retry();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(posts).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(document.body).not.toHaveFocus();
  });

  it('keeps the focus in the panel when the answer is a finished request', async () => {
    respond = () => {
      requests[NEW] = { ...aiRequestMock('done'), id: NEW };
      return HttpResponse.json(requests[NEW], { status: 201 });
    };
    await open();
    await retry();
    await screen.findByText('The answer is ready');
    expect(stateStatus()).toHaveFocus();
  });

  it('waits out the rate limit, shared with the form', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    respond = rateLimited(150_000);
    await open();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await retry(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('too many questions');
    expect(screen.getByText('You can ask again in 3 minutes.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();

    await user.click(newQuestion());
    expect(screen.getByRole('alert')).toHaveTextContent('too many questions');
    expect(screen.getByRole('textbox')).toHaveValue('');
    await user.type(screen.getByRole('textbox'), 'Another');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(150_000));
    expect(posts).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('enables Retry again once the wait is over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    respond = rateLimited(5000);
    await open();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await retry(user);
    await screen.findByRole('alert');
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(screen.getByText('You can ask again now.')).toBeInTheDocument();
    respond = accepted;
    await retry(user);
    await screen.findByText('Position in the queue: 3');
  });

  it('says when a spent day starts over, with no countdown', async () => {
    respond = () => HttpResponse.json(aiQuotaExhaustedMock(), { status: 429 });
    await open();
    await retry();
    expect(await screen.findByRole('alert')).toHaveTextContent('You can try again after');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(posts).toHaveLength(1);
  });

  it('leaves the text typed in the form as it is', async () => {
    updateAskDraft(SLUG, { text: 'Question a' });
    await open();
    await retry();
    await screen.findByText('Position in the queue: 3');
    expect(getAskDraft(SLUG).text).toBe('Question a');
  });

  it('keeps the pieces that come before the answer to the POST', async () => {
    // A read that finds `QUEUED` starts the preview anew, so this one is found running.
    const held = holdAnswer(() => {
      requests[NEW] = { ...aiRequestMock('running'), id: NEW };
      return HttpResponse.json({ ...aiRequestMock('queued'), id: NEW }, { status: 201 });
    });
    server.use(http.post('*/api/ai/requests', held.handler));
    await open();
    await retry();
    await held.asked;
    act(() => {
      listeners.get(AI_DELTA_EVENT)?.({ requestId: NEW, index: 0, text: 'Early' });
    });
    act(() => {
      held.answer();
    });
    await screen.findByText('Preparing the answer');
    expect(getAnswerPreview(NEW)).toBe('Early');
  });

  it.each([
    ['success', accepted],
    ['failure', rateLimited(150_000)],
  ])('drops a late %s after sign-out', async (_name, answer) => {
    const held = holdAnswer(answer);
    server.use(
      http.post('*/api/ai/requests', held.handler),
      http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })),
    );
    const view = await open();
    await retry();
    await held.asked;
    const mutation = view.queryClient.getMutationCache().getAll()[0];
    await act(() => signOut());
    act(() => {
      held.answer();
    });
    await waitFor(() => {
      expect(mutation?.state.status).not.toBe('pending');
    });
    expect(readStoredRequestId(SLUG)).toBeNull();
    expect(getAskDraft(SLUG)).toMatchObject({ sending: false, retryError: null, wait: null });
  });

  it.each(['Send', 'Retry'])(
    'keeps a late refusal of %s in its own workspace after a switch',
    async (action) => {
      const held = holdAnswer(rateLimited(150_000));
      server.use(http.post('*/api/ai/requests', held.handler));
      const view = action === 'Retry' ? await open() : render();
      if (action === 'Retry') await retry();
      else await userEvent.type(screen.getByRole('textbox'), 'Why?{Control>}{Enter}{/Control}');
      await held.asked;
      view.rerender(<AskAi workspaceSlug="other" />);
      act(() => {
        held.answer();
      });
      await waitFor(() => {
        expect(getAskDraft(SLUG).sending).toBe(false);
      });
      expect(getAskDraft(SLUG).wait).not.toBeNull();
      expect(getAskDraft('other')).toMatchObject({ error: null, retryError: null, wait: null });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    },
  );

  it('drops an old "too many questions" once a retry is accepted', async () => {
    updateAskDraft(SLUG, { wait: startRateLimitWait(0) });
    await open();
    expect(screen.getByRole('alert')).toHaveTextContent('too many questions');
    await retry();
    await screen.findByText('Position in the queue: 3');
    expect(getAskDraft(SLUG).wait).toBeNull();
  });

  it('has the status for the wait in place before there is one to tell', async () => {
    respond = rateLimited(150_000);
    await open();
    const [, waitStatus] = screen.getAllByRole('status');
    expect(waitStatus).toBeEmptyDOMElement();
    // `display: none` would take it out of the accessibility tree.
    expect(waitStatus).not.toHaveClass('empty:hidden');
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent);
    };
    await retry();
    await screen.findByRole('alert');
    expect(waitStatus).toHaveTextContent('You can ask again in 3 minutes.');
    // The wait is scrolled into view with its refusal, not left below it.
    expect(scrolled.at(-1)).toBe(
      'You have asked too many questions.You can ask again in 3 minutes.',
    );
  });

  it('leaves another workspace alone when the answer comes after a switch', async () => {
    const held = holdAnswer(accepted);
    server.use(http.post('*/api/ai/requests', held.handler));
    const view = await open();
    await retry();
    await held.asked;
    view.rerender(<AskAi workspaceSlug="other" />);
    act(() => {
      held.answer();
    });
    await waitFor(() => {
      expect(readStoredRequestId(SLUG)).toBe(NEW);
    });
    expect(readStoredRequestId('other')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('keeps the answer to a send in its own workspace after a switch', async () => {
    const held = holdAnswer(accepted);
    server.use(http.post('*/api/ai/requests', held.handler));
    const view = render();
    await userEvent.type(screen.getByRole('textbox'), 'Why?{Control>}{Enter}{/Control}');
    await held.asked;
    view.rerender(<AskAi workspaceSlug="other" />);
    act(() => {
      held.answer();
    });
    await waitFor(() => {
      expect(readStoredRequestId(SLUG)).toBe(NEW);
    });
    expect(readStoredRequestId('other')).toBeNull();
  });

  it.each([
    [
      'replaced by another question',
      () => {
        storeRequestId(SLUG, B);
      },
    ],
    ['gone with the session', () => void signOut()],
  ])('does nothing when the request is %s', async (_name, change) => {
    server.use(http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })));
    requests[A] = failed(A);
    storeRequestId(SLUG, A);
    renderWithApi(<Probe />);
    await waitFor(() => {
      expect(asked?.request?.id).toBe(A);
    });
    const stale = asked?.retry;
    await act(async () => {
      change();
      await Promise.resolve();
    });
    act(() => {
      stale?.();
    });
    expect(getAskDraft(SLUG).sending).toBe(false);
    expect(posts).toHaveLength(0);
  });

  it('does not ask during a wait, however it is called', async () => {
    requests[A] = failed(A);
    storeRequestId(SLUG, A);
    updateAskDraft(SLUG, { wait: startRateLimitWait(60_000) });
    renderWithApi(<Probe />);
    await waitFor(() => {
      expect(asked?.request?.id).toBe(A);
    });
    act(() => {
      asked?.retry();
    });
    expect(getAskDraft(SLUG).sending).toBe(false);
  });

  it.each([
    ['once for two calls in one go', 'ai.provider_timeout', 1],
    ['never for a failure asking cannot cure', 'ai.disabled', 0],
  ] as const)('asks %s', async (_name, code, times) => {
    requests[A] = failed(A, code);
    storeRequestId(SLUG, A);
    renderWithApi(<Probe />);
    await waitFor(() => {
      expect(asked?.request?.id).toBe(A);
    });
    act(() => {
      asked?.retry();
      asked?.retry();
    });
    await waitFor(() => {
      expect(getAskDraft(SLUG).sending).toBe(false);
    });
    expect(posts).toHaveLength(times);
  });
});
