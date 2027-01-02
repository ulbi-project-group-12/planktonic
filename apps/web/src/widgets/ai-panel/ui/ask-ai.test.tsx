import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_REQUEST_MOCK_ID, aiRequestHandlers, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  getAiRequestGetQueryKey,
  refreshAccessToken,
  sessionStore,
  signIn,
  signOut,
} from '@/shared/api';
import {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { resetAskDrafts } from '../model/ask-drafts';
import { AskAi } from './ask-ai';

const SLUG = 'team';
const KEY = `ai-panel:${SLUG}`;
const QUESTION = 'What did we decide?';

/** Every call the panel made, with the body of a POST. */
function watchCalls() {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  server.events.on('request:start', ({ request }) => {
    const call: (typeof calls)[number] = {
      method: request.method,
      path: new URL(request.url).pathname,
    };
    calls.push(call);
    if (request.method === 'POST') {
      void request
        .clone()
        .text()
        .then((text) => {
          call.body = text ? (JSON.parse(text) as unknown) : undefined;
        });
    }
  });
  return {
    all: calls,
    posts: () => calls.filter((call) => call.method === 'POST'),
    gets: () => calls.filter((call) => call.method === 'GET'),
  };
}

/** The texts scrolled into view, in order. */
const scrolledTo: string[] = [];

/** jsdom has no `matchMedia`. */
const touchScreen = (coarse: boolean) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: coarse && query === '(pointer: coarse)',
  }));
};

const render = () => renderWithApi(<AskAi workspaceSlug={SLUG} />);

async function ask(user = userEvent.setup()) {
  await user.type(screen.getByRole('textbox', { name: 'Question' }), QUESTION);
  await user.click(screen.getByRole('button', { name: 'Send' }));
  return user;
}

/**
 * Resolves once the mutation under way has settled, its callbacks included. Take it before the
 * session ends: `queryClient.clear()` empties the mutation cache, so `isMutating()` is 0 at once.
 */
function lateMutation(queryClient: QueryClient) {
  const mutation = queryClient
    .getMutationCache()
    .getAll()
    .find(({ state }) => state.status === 'pending');
  if (!mutation) throw new Error('No mutation is under way');
  return () =>
    waitFor(() => {
      expect(mutation.state.status).not.toBe('pending');
    });
}

describe('AskAi', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    touchScreen(false);
    scrolledTo.length = 0;
    // jsdom does not implement it.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolledTo.push(this.textContent);
    };
    sessionStore.setState({ accessToken: undefined });
  });

  afterEach(() => {
    server.events.removeAllListeners();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    onlineManager.setOnline(true);
  });

  it('starts empty, with the question field focused and nothing to send', () => {
    render();
    expect(screen.getByRole('textbox', { name: 'Question' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByText('Ask a question about this workspace.')).toBeInTheDocument();
  });

  it('asks about the workspace and shows the place in the queue', async () => {
    server.use(...aiRequestHandlers('queued'));
    const calls = watchCalls();
    render();
    await ask();

    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Your question is in the queue');
    expect(calls.posts()).toHaveLength(1);
    expect(calls.posts()[0]?.body).toMatchObject({
      kind: 'QA',
      scope: { type: 'WORKSPACE', workspaceSlug: SLUG },
      question: QUESTION,
    });
    expect(window.sessionStorage.getItem(KEY)).toBe(AI_REQUEST_MOCK_ID);
  });

  it('sends with Ctrl+Enter', async () => {
    server.use(...aiRequestHandlers('queued'));
    render();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox'), `${QUESTION}{Control>}{Enter}{/Control}`);
    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
  });

  it('sends once when the shortcut repeats before the form reacts', async () => {
    server.use(...aiRequestHandlers('queued'));
    const calls = watchCalls();
    render();
    const field = screen.getByRole('textbox');
    await userEvent.type(field, QUESTION);
    fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
    await screen.findByText('Position in the queue: 3');
    expect(calls.posts()).toHaveLength(1);
  });

  it('refuses a question that is too long', async () => {
    render();
    const user = userEvent.setup();
    await user.click(screen.getByRole('textbox'));
    await user.paste('a'.repeat(2001));
    expect(screen.getByRole('alert')).toHaveTextContent('2000 characters or fewer');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('shows a running question', async () => {
    server.use(...aiRequestHandlers('running'));
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    expect(await screen.findByText('Preparing the answer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it.each(['queued', 'running'] as const)(
    'lets the keyboard reach and scroll the question while it is %s',
    async (state) => {
      server.use(...aiRequestHandlers(state));
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      render();
      const region = await screen.findByRole('region', { name: 'Your question' });
      await userEvent.tab();
      expect(region).toHaveFocus();
    },
  );

  it('renders the finished answer as Markdown, then takes a new question', async () => {
    const done = aiRequestMock('done');
    server.use(
      http.get('*/api/ai/requests/:requestId', () =>
        HttpResponse.json({
          ...done,
          question: QUESTION,
          result: { ...done.result, text: 'Ship on **Friday** <img src="x">' },
        }),
      ),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();

    expect((await screen.findByText('Friday')).tagName).toBe('STRONG');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('The answer is ready');
    expect(screen.getByText(QUESTION)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'New question' }));
    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it('shows the sources of a finished answer, and nothing of a link in its text', async () => {
    server.use(...aiRequestHandlers('done'));
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();

    const sources = await screen.findByRole('list', { name: 'Sources' });
    expect(sources.children).toHaveLength(3);
    // The mark in the text and the row of the one source that can be opened.
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('says that an answer is hidden while its author may not read it', async () => {
    server.use(...aiRequestHandlers('hidden'));
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    const { queryClient } = render();
    const hidden = 'The answer is hidden: you can’t open everything it is based on.';

    expect(await screen.findByText(hidden)).toBeInTheDocument();
    expect(screen.getByRole('status')).not.toHaveTextContent('ready');
    expect(screen.getByRole('button', { name: 'New question' })).toBeInTheDocument();

    const key = getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID);
    act(() => {
      queryClient.setQueryData(key, aiRequestMock('done'));
    });
    expect(await screen.findByRole('list', { name: 'Sources' })).toBeInTheDocument();
    expect(screen.queryByText(hidden)).not.toBeInTheDocument();

    act(() => {
      queryClient.setQueryData(key, aiRequestMock('hidden'));
    });
    expect(await screen.findByText(hidden)).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('puts nothing above the links of an answer when a later read or two of it fail', async () => {
    server.use(...aiRequestHandlers('done'));
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    const { queryClient } = render();
    await screen.findByRole('list', { name: 'Sources' });
    const status = screen.getByRole('status').textContent;

    server.use(
      http.get('*/api/ai/requests/:requestId', () => new HttpResponse(null, { status: 503 })),
    );
    const calls = watchCalls();
    for (let read = 0; read < 2; read += 1) {
      await act(() =>
        queryClient.refetchQueries({ queryKey: getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID) }),
      );
    }

    expect(calls.gets()).toHaveLength(2);
    expect(screen.getByRole('status').textContent).toBe(status);
    expect(screen.getByRole('list', { name: 'Sources' })).toBeInTheDocument();
  });

  it('shows why a question failed', async () => {
    server.use(...aiRequestHandlers('error'));
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    expect(
      await screen.findByText(/The assistant was too busy and did not get to this request/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New question' })).toBeInTheDocument();
  });

  it('keeps the question and says why when the server refuses it', async () => {
    server.use(...aiRequestHandlers('quota-exhausted'));
    const calls = watchCalls();
    render();
    await ask();

    expect(await screen.findByRole('alert')).toHaveTextContent('The AI limit is reached for now.');
    expect(screen.getByRole('textbox')).toHaveValue(QUESTION);
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(calls.gets()).toHaveLength(0);
  });

  it('repeats a question the network lost under the same clientRequestId', async () => {
    server.use(http.post('*/api/ai/requests', () => HttpResponse.error()));
    const calls = watchCalls();
    render();
    const user = await ask();
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t send the question');

    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(calls.posts()[1]?.body).toBeDefined();
    });
    expect(calls.posts()[1]?.body).toEqual(calls.posts()[0]?.body);
  });

  it('sends a double click once, also after the panel is reopened meanwhile', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      ...aiRequestHandlers('queued').slice(1),
      http.post('*/api/ai/requests', async () => {
        await held;
        return HttpResponse.json(aiRequestMock('queued'), { status: 201 });
      }),
    );
    const calls = watchCalls();
    const first = render();
    const user = userEvent.setup();
    await user.type(screen.getByRole('textbox'), QUESTION);
    await user.dblClick(screen.getByRole('button', { name: 'Send' }));
    first.unmount();

    renderWithApi(<AskAi workspaceSlug={SLUG} />, { queryClient: first.queryClient });
    await user.type(screen.getByRole('textbox'), 'Another one{Control>}{Enter}{/Control}');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    act(() => {
      answer();
    });
    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(calls.posts()).toHaveLength(1);
  });

  it('drops an answer that arrives after sign-out', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let answered = false;
    server.use(
      http.post('*/api/ai/requests', async () => {
        await held;
        answered = true;
        return HttpResponse.json(aiRequestMock('queued'), { status: 201 });
      }),
      http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })),
    );
    const { queryClient } = render();
    await ask();

    const settled = lateMutation(queryClient);
    await act(async () => {
      await signOut();
      queryClient.clear();
      answer();
    });
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    await settled();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))).toBeUndefined();
  });

  it('forgets a question it may not read', async () => {
    server.use(
      http.get('*/api/ai/requests/:requestId', () =>
        HttpResponse.json(
          {
            statusCode: 404,
            code: 'ai.request_not_found',
            message: 'Not found',
            error: 'Not Found',
          },
          { status: 404 },
        ),
      ),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    const calls = watchCalls();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render();
    expect(await screen.findByRole('textbox')).toBeInTheDocument();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(calls.gets()).toHaveLength(1);
  });

  it('reopens on the stored question without asking it again', async () => {
    server.use(...aiRequestHandlers('queued'));
    const calls = watchCalls();
    const first = render();
    await ask();
    await screen.findByText('Position in the queue: 3');
    first.unmount();

    render();
    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(calls.posts()).toHaveLength(1);
    expect(calls.gets().length).toBeGreaterThan(0);
  });

  it('polls until the status is final and keeps the last state through a failed read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        if (reads === 1) return HttpResponse.json(aiRequestMock('running'));
        if (reads === 2) return HttpResponse.error();
        return HttpResponse.json(aiRequestMock('done'));
      }),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await screen.findByText('Preparing the answer');

    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(reads).toBe(2);
    expect(screen.getByText('Preparing the answer')).toBeInTheDocument();

    // One failure doubles the pause.
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(await screen.findByText('The answer is ready')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(reads).toBe(3);
  });

  it('cancels a waiting question', async () => {
    server.use(...aiRequestHandlers('queued'));
    render();
    const user = await ask();
    await screen.findByText('Position in the queue: 3');
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('cancelled'))),
    );

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('The question was cancelled')).toBeInTheDocument();
  });

  it('shows how a question ended when it can no longer be cancelled', async () => {
    let status: 'running' | 'done' = 'running';
    server.use(
      // Its `.../cancel` answers 409.
      ...aiRequestHandlers('done').slice(2),
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock(status))),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    status = 'done';

    await userEvent.click(cancel);
    expect(await screen.findByText('The answer is ready')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the draft through a closed panel, apart for each workspace', async () => {
    const first = render();
    await userEvent.type(screen.getByRole('textbox'), 'Half a question');
    first.unmount();

    const other = renderWithApi(<AskAi workspaceSlug="other" />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    other.unmount();

    render();
    expect(screen.getByRole('textbox')).toHaveValue('Half a question');
  });

  it('shows a send that failed while closed and repeats it under the same id', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.post('*/api/ai/requests', async () => {
        await held;
        return HttpResponse.error();
      }),
    );
    const calls = watchCalls();
    const first = render();
    await ask();
    first.unmount();
    act(() => {
      answer();
    });
    await waitFor(() => {
      expect(first.queryClient.isMutating()).toBe(0);
    });

    renderWithApi(<AskAi workspaceSlug={SLUG} />, { queryClient: first.queryClient });
    expect(screen.getByRole('textbox')).toHaveValue(QUESTION);
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t send the question');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(calls.posts()[1]?.body).toBeDefined();
    });
    expect(calls.posts()[1]?.body).toEqual(calls.posts()[0]?.body);
  });

  it('forgets the draft and the error on sign-out', async () => {
    server.use(
      http.post('*/api/ai/requests', () => HttpResponse.error()),
      http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })),
    );
    sessionStore.setState({ accessToken: 'token' });
    const first = render();
    await ask();
    await screen.findByRole('alert');
    first.unmount();

    await act(() => signOut());
    render();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not send on the Enter of an input method', async () => {
    server.use(...aiRequestHandlers('queued'));
    const calls = watchCalls();
    render();
    const field = screen.getByRole('textbox');
    await userEvent.type(field, QUESTION);
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true, isComposing: true });
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true, keyCode: 229 });
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(calls.posts()).toHaveLength(0);
  });

  it('drops a cancellation that answers after sign-out', async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
      http.post('*/api/ai/requests/:requestId/cancel', async () => {
        await held;
        return HttpResponse.json(aiRequestMock('cancelled'));
      }),
      http.post('*/api/auth/logout', () => new HttpResponse(null, { status: 204 })),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    const { queryClient } = render();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));

    const settled = lateMutation(queryClient);
    await act(async () => {
      await signOut();
      queryClient.clear();
      answer();
    });
    await settled();
    expect(
      queryClient.getQueryData<{ status: string }>(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))
        ?.status,
    ).not.toBe('CANCELLED');
  });

  it('is not undone by a read that was on its way when the question was cancelled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let reads = 0;
    server.use(
      http.get('*/api/ai/requests/:requestId', async () => {
        reads += 1;
        if (reads > 1) await held;
        return HttpResponse.json(aiRequestMock('running'));
      }),
      http.post('*/api/ai/requests/:requestId/cancel', () =>
        HttpResponse.json(aiRequestMock('cancelled')),
      ),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await screen.findByText('Preparing the answer');
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(reads).toBe(2);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('The question was cancelled')).toBeInTheDocument();
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText('The question was cancelled')).toBeInTheDocument();
  });

  it('slows down while reads fail, says so, and speeds up after a success', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    let failing = true;
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return failing
          ? new HttpResponse(null, { status: 503 })
          : HttpResponse.json(aiRequestMock('running'));
      }),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    // At once, then after 3, 6, 12 and 15 s: not one every 1.5 s.
    expect(reads).toBeGreaterThanOrEqual(5);
    expect(reads).toBeLessThanOrEqual(7);
    expect(screen.getByRole('status')).toHaveTextContent('Can’t load the answer right now');
    expect(screen.queryByText('Loading your question')).not.toBeInTheDocument();

    failing = false;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.queryByText(/Can’t load the answer/)).not.toBeInTheDocument();
    const before = reads;
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(reads - before).toBeGreaterThanOrEqual(3);
  });

  it('waits as long as a 429 asks', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return HttpResponse.json(
          {
            statusCode: 429,
            code: 'request.rate_limited',
            message: 'Too fast',
            error: 'Too Many Requests',
            retryAfterMs: 30_000,
          },
          { status: 429 },
        );
      }),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await act(() => vi.advanceTimersByTimeAsync(28_000));
    expect(reads).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(reads).toBe(2);
  });

  it('keeps a late answer to a send from the account that signs in next', async () => {
    const post = holdAnswer(() => HttpResponse.json(aiRequestMock('queued'), { status: 201 }));
    server.use(http.post('*/api/ai/requests', post.handler));
    startTestSession();
    const { queryClient } = render();
    await ask();

    const settled = lateMutation(queryClient);
    await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn: true }));
    act(() => {
      post.answer();
    });
    await settled();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))).toBeUndefined();
  });

  it('keeps a late answer to a cancellation from the account that signs in next', async () => {
    const cancel = holdAnswer(() =>
      HttpResponse.json({ ...aiRequestMock('cancelled'), question: 'Secret of A' }),
    );
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
      http.post('*/api/ai/requests/:requestId/cancel', cancel.handler),
    );
    startTestSession();
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    const { queryClient, unmount } = render();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    // The gate takes the pages away with the session.
    unmount();

    const settled = lateMutation(queryClient);
    await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn: true }));
    act(() => {
      cancel.answer();
    });
    await settled();
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))).toBeUndefined();
  });

  it('keeps a late failure of a send from the account that signs in next', async () => {
    const post = holdAnswer(() => HttpResponse.error());
    server.use(http.post('*/api/ai/requests', post.handler));
    startTestSession();
    const first = render();
    await ask();
    first.unmount();

    const settled = lateMutation(first.queryClient);
    await act(() => leaveFromAnotherTab({ queryClient: first.queryClient, nextUserSignsIn: true }));
    act(() => {
      post.answer();
    });
    await settled();
    render();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops an answer that arrives while a sign-out waits for the server', async () => {
    const post = holdAnswer(() => HttpResponse.json(aiRequestMock('queued'), { status: 201 }));
    const logout = holdAnswer(() => new HttpResponse(null, { status: 204 }));
    server.use(
      http.post('*/api/ai/requests', post.handler),
      http.post('*/api/auth/logout', logout.handler),
    );
    startTestSession();
    const { queryClient } = render();
    await ask();

    const settled = lateMutation(queryClient);
    let leaving = Promise.resolve();
    act(() => {
      leaving = signOut();
      post.answer();
    });
    await settled();
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    await act(async () => {
      logout.answer();
      await leaving;
    });
  });

  it('gives an edited question a new clientRequestId', async () => {
    server.use(http.post('*/api/ai/requests', () => HttpResponse.error()));
    const calls = watchCalls();
    render();
    const user = await ask();
    await screen.findByRole('alert');
    await user.type(screen.getByRole('textbox'), ' And why?');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(calls.posts()[1]?.body).toBeDefined();
    });
    const ids = calls
      .posts()
      .map((call) => (call.body as { clientRequestId: string }).clientRequestId);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('keeps the text typed while the question was being sent', async () => {
    const post = holdAnswer(() => HttpResponse.json(aiRequestMock('done'), { status: 201 }));
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('done'))),
      http.post('*/api/ai/requests', post.handler),
    );
    render();
    const user = await ask();
    await user.type(screen.getByRole('textbox'), ' And why?');
    act(() => {
      post.answer();
    });
    await user.click(await screen.findByRole('button', { name: 'New question' }));
    expect(screen.getByRole('textbox')).toHaveValue(`${QUESTION} And why?`);
  });

  const rateLimited = (retryAfterMs: number) =>
    HttpResponse.json(
      {
        statusCode: 429,
        code: 'request.rate_limited',
        message: 'Too fast',
        error: 'Too Many Requests',
        retryAfterMs,
      },
      { status: 429 },
    );

  it('says how long the rate limit lasts, keeps the question and sends it after the wait', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.use(
      http.post('*/api/ai/requests', () => rateLimited(150_000), { once: true }),
      ...aiRequestHandlers('queued'),
    );
    const calls = watchCalls();
    const first = render();
    const user = await ask(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));

    const refusal = await screen.findByRole('alert');
    expect(refusal).toHaveTextContent(/^You have asked too many questions\.$/);
    // What changes with time is announced quietly, outside the alert.
    expect(screen.getByText('You can ask again in 3 minutes.')).toHaveRole('status');
    expect(screen.getByRole('textbox')).toHaveValue(QUESTION);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    // The shortcut does not go round the disabled button.
    await user.type(screen.getByRole('textbox'), '{Control>}{Enter}{/Control}');
    expect(calls.posts()).toHaveLength(1);

    // The wait goes on while the panel is closed.
    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(100_000));
    render();
    expect(screen.getByText(/less than a minute/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(51_000));
    expect(screen.getByText('You can ask again now.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(calls.posts()).toHaveLength(2);
    expect(calls.posts()[1]?.body).toEqual(calls.posts()[0]?.body);
  });

  it('counts the last minute down for the eyes, and tells a screen reader once (UL-419)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.use(http.post('*/api/ai/requests', () => rateLimited(3_000)));
    render();
    await ask(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));

    const count = await screen.findByText('Retry in 3 s', { selector: '[aria-hidden]' });
    const said = screen.getByText('Retry in 3 s', { selector: '.sr-only' });
    expect(said.parentElement).toHaveRole('status');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(count).toHaveTextContent('Retry in 2 s');
    expect(said).toHaveTextContent('Retry in 3 s');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText('You can ask again now.')).toHaveRole('status');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it.each([
    ['en', 7_200_000, 'in 120 minutes.'],
    ['en', 7_201_000, 'in 3 hours.'],
    ['en', 7 * 86_400_000, 'in 7 days.'],
    ['ru', 21 * 60_000, 'через 21 минуту.'],
    ['ru', 22 * 3_600_000, 'через 22 часа.'],
    ['ru', 7 * 86_400_000, 'через 7 дней.'],
  ] as const)('tells a wait in a readable unit (%s, %i ms)', async (locale, ms, text) => {
    // The clock stands still, so the wait does not shrink before it is read.
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    server.use(http.post('*/api/ai/requests', () => rateLimited(ms)));
    renderWithApi(<AskAi workspaceSlug={SLUG} />, { locale });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: QUESTION } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true });
    await screen.findByRole('alert');
    expect(screen.getByText(text, { exact: false })).toHaveRole('status');
  });

  it('never waits longer than it was asked to when the clock is set back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.use(http.post('*/api/ai/requests', () => rateLimited(60_000)));
    render();
    await ask(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));
    expect(await screen.findByText(/in 1 minute|less than a minute/)).toBeInTheDocument();

    vi.setSystemTime(Date.now() - 3_600_000);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByText(/less than a minute/)).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText('You can ask again now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('does not poll in a loop when a 429 asks for a wait no timer can hold', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return rateLimited(2 ** 31);
      }),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await act(() => vi.advanceTimersByTimeAsync(290_000));
    expect(reads).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(reads).toBe(2);
  });

  describe('focus after sending from the keyboard', () => {
    /** Sends with the button in a dialog, which takes the focus of a button that disables itself. */
    async function sendInDialog(respond: () => Response) {
      const post = holdAnswer(respond);
      server.use(
        http.post('*/api/ai/requests', post.handler),
        http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('queued'))),
      );
      renderWithApi(
        <div role="dialog" tabIndex={-1}>
          <AskAi workspaceSlug={SLUG} />
          <button type="button">Elsewhere</button>
        </div>,
      );
      const user = userEvent.setup();
      await user.type(screen.getByRole('textbox'), QUESTION);
      await user.tab();
      expect(screen.getByRole('button', { name: 'Send' })).toHaveFocus();
      await user.keyboard('{Enter}');
      await post.asked;
      act(() => {
        screen.getByRole('dialog').focus();
      });
      return post;
    }

    const accepted = () => HttpResponse.json(aiRequestMock('queued'), { status: 201 });

    it('goes to the question after an error', async () => {
      const post = await sendInDialog(() => HttpResponse.error());
      act(() => {
        post.answer();
      });
      await screen.findByRole('alert');
      expect(screen.getByRole('textbox')).toHaveFocus();
    });

    it('goes to the state, not to a button, once the question is accepted', async () => {
      const post = await sendInDialog(accepted);
      act(() => {
        post.answer();
      });
      const cancel = await screen.findByRole('button', { name: 'Cancel' });
      expect(screen.getByRole('status')).toHaveFocus();
      await userEvent.tab();
      expect(screen.getByRole('region', { name: 'Your question' })).toHaveFocus();
      await userEvent.tab();
      expect(cancel).toHaveFocus();
    });

    it('leaves the field alone after an error on a touch screen', async () => {
      touchScreen(true);
      const post = await sendInDialog(() => HttpResponse.error());
      act(() => {
        post.answer();
      });
      await screen.findByRole('alert');
      expect(screen.getByRole('textbox')).not.toHaveFocus();
    });

    it('leaves the field alone while a rate limit lasts', async () => {
      const post = await sendInDialog(() => rateLimited(150_000));
      act(() => {
        post.answer();
      });
      await screen.findByRole('alert');
      expect(screen.getByRole('textbox')).not.toHaveFocus();
    });

    // `{Enter>5/}` repeats the key five times; it goes to whatever has the focus.
    const twiceOrHeld = [
      ['pressed twice', '{Enter}'],
      ['held', '{Enter>5/}'],
    ] as const;

    it.each(twiceOrHeld)('cancels nothing when Enter is %s on Send', async (_name, keys) => {
      const calls = watchCalls();
      const post = await sendInDialog(accepted);
      act(() => {
        post.answer();
      });
      await screen.findByRole('button', { name: 'Cancel' });
      await userEvent.keyboard(keys);
      expect(calls.posts()).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    });

    it('keeps the question when Enter is held on Send through an error', async () => {
      const calls = watchCalls();
      const post = await sendInDialog(() => HttpResponse.error());
      act(() => {
        post.answer();
      });
      await screen.findByRole('alert');
      const field = screen.getByRole('textbox');
      const repeat = fireEvent.keyDown(field, { key: 'Enter', repeat: true });
      expect(repeat).toBe(false);
      // A new press is typing again, and at the end of the text.
      await userEvent.keyboard('{Enter}');
      expect(field).toHaveValue(`${QUESTION}\n`);
      expect(calls.posts()).toHaveLength(1);
    });

    it('does not send again and again while the shortcut is held', async () => {
      server.use(http.post('*/api/ai/requests', () => HttpResponse.error()));
      const calls = watchCalls();
      render();
      const field = screen.getByRole<HTMLTextAreaElement>('textbox');
      await userEvent.type(field, QUESTION);
      field.setSelectionRange(4, 4);
      fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
      await screen.findByRole('alert');
      // The field never lost the focus, so the caret stays too.
      expect(field.selectionStart).toBe(4);
      fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true, repeat: true });
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(calls.posts()).toHaveLength(1);
    });

    it.each([
      ['a cancellation', () => HttpResponse.json(aiRequestMock('cancelled')), 'New question'],
      ['a failed cancellation', () => HttpResponse.error(), 'Cancel'],
    ])('presses nothing by itself after %s', async (_name, respond, button) => {
      const cancel = holdAnswer(respond);
      server.use(
        http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
        http.post('*/api/ai/requests/:requestId/cancel', cancel.handler),
      );
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      const calls = watchCalls();
      renderWithApi(
        <div role="dialog" tabIndex={-1}>
          <AskAi workspaceSlug={SLUG} />
        </div>,
      );
      (await screen.findByRole('button', { name: 'Cancel' })).focus();
      await userEvent.keyboard('{Enter}');
      await cancel.asked;
      act(() => {
        // Where the focus of a button disabled under it ends up in the real dialog.
        screen.getByRole('dialog').focus();
        cancel.answer();
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: button })).toBeEnabled();
      });
      expect(screen.getByRole('status')).toHaveFocus();
      await userEvent.keyboard('{Enter}{Enter>5/}');
      expect(calls.posts()).toHaveLength(1);
      expect(window.sessionStorage.getItem(KEY)).toBe(AI_REQUEST_MOCK_ID);
    });

    it('does not turn Cancel into New question under the focus', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let status: 'running' | 'done' = 'running';
      server.use(
        http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock(status))),
      );
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      render();
      (await screen.findByRole('button', { name: 'Cancel' })).focus();
      status = 'done';
      await act(() => vi.advanceTimersByTimeAsync(1500));
      expect(await screen.findByRole('button', { name: 'New question' })).not.toHaveFocus();
      expect(screen.getByRole('status')).toHaveFocus();
    });

    it.each([
      ['an error', () => HttpResponse.error(), 'Send'],
      ['an accepted question', accepted, 'Cancel'],
    ])('stays where the person moved it after %s', async (_name, respond, button) => {
      const post = await sendInDialog(respond);
      const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
      act(() => {
        elsewhere.focus();
      });
      act(() => {
        post.answer();
      });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: button })).toBeEnabled();
      });
      expect(elsewhere).toHaveFocus();
    });
  });

  it('scrolls to a new error and leaves the focus in the field', async () => {
    server.use(http.post('*/api/ai/requests', () => HttpResponse.error()));
    render();
    const user = await ask();
    await screen.findByRole('alert');
    expect(scrolledTo).toEqual([expect.stringContaining('Couldn’t send the question')]);
    // The same text again is a new error.
    await user.type(screen.getByRole('textbox'), '{Control>}{Enter}{/Control}');
    await waitFor(() => {
      expect(scrolledTo).toHaveLength(2);
    });
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('scrolls to the message about a failed cancellation', async () => {
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
      http.post('*/api/ai/requests/:requestId/cancel', () => HttpResponse.error()),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await screen.findByRole('alert');
    expect(scrolledTo).toEqual([expect.stringContaining('Couldn’t cancel')]);
  });

  it('takes a workspace called constructor', () => {
    renderWithApi(<AskAi workspaceSlug="constructor" />);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('drops the warning about failed reads once a cancellation is answered', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('*/api/ai/requests/:requestId', () => {
        reads += 1;
        return reads === 1
          ? HttpResponse.json(aiRequestMock('running'))
          : new HttpResponse(null, { status: 503 });
      }),
      http.post('*/api/ai/requests/:requestId/cancel', () =>
        HttpResponse.json(aiRequestMock('cancelled')),
      ),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    await screen.findByText('Preparing the answer');
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(screen.getByText(/Can’t load the answer/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('The question was cancelled')).toBeInTheDocument();
    expect(screen.queryByText(/Can’t load the answer/)).not.toBeInTheDocument();
  });

  describe('a question left before its state was known', () => {
    const FIRST = AI_REQUEST_MOCK_ID;
    const SECOND = AI_REQUEST_MOCK_ID.slice(0, -1) + '2';
    const back = () => screen.queryByRole('button', { name: /^Back to/ });
    const press = (name: string | RegExp) => {
      fireEvent.click(screen.getByRole('button', { name }));
    };

    /** The reads fail until `up()`; then every question is done and answers with its id. */
    function unreachableApi() {
      let isUp = false;
      server.use(
        http.get('*/api/ai/requests/:requestId', ({ params }) =>
          isUp
            ? HttpResponse.json({
                ...aiRequestMock('done'),
                id: params.requestId,
                question: `Question ${String(params.requestId)}`,
              })
            : new HttpResponse(null, { status: 503 }),
        ),
        http.post('*/api/ai/requests', () =>
          HttpResponse.json({ ...aiRequestMock('queued'), id: SECOND }, { status: 201 }),
        ),
      );
      return () => {
        isUp = true;
      };
    }

    it('can be returned to, also after the panel was closed, and is forgotten once seen', async () => {
      const up = unreachableApi();
      window.sessionStorage.setItem(KEY, FIRST);
      const first = render();
      press('New question');
      expect(screen.getByRole('textbox')).toBeInTheDocument();
      first.unmount();

      render();
      up();
      press('Back to the earlier question');
      expect(await screen.findByText(`Question ${FIRST}`)).toBeInTheDocument();
      press('New question');
      expect(back()).not.toBeInTheDocument();
      expect(window.sessionStorage).toHaveLength(0);
    });

    it('can be forgotten when its state cannot be read', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      unreachableApi();
      window.sessionStorage.setItem(KEY, FIRST);
      render();
      expect(screen.queryByRole('button', { name: 'Forget' })).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(12_000));
      press('Forget');
      expect(screen.getByRole('textbox')).toHaveFocus();
      expect(back()).not.toBeInTheDocument();
      expect(window.sessionStorage).toHaveLength(0);
    });

    it('keeps the focus when it can be read after all', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const up = unreachableApi();
      window.sessionStorage.setItem(KEY, FIRST);
      render();
      await act(() => vi.advanceTimersByTimeAsync(12_000));
      screen.getByRole('button', { name: 'Forget' }).focus();
      up();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(await screen.findByText(`Question ${FIRST}`)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Forget' })).not.toBeInTheDocument();
      expect(screen.getByText('The answer is ready').closest('[role="status"]')).toHaveFocus();
    });

    it('keeps the focus when it turns out to be running', async () => {
      let answer: (() => void) | undefined;
      server.use(
        http.get('*/api/ai/requests/:requestId', async () => {
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
          return HttpResponse.json({ ...aiRequestMock('running'), id: FIRST, question: QUESTION });
        }),
      );
      window.sessionStorage.setItem(KEY, FIRST);
      render();
      screen.getByRole('button', { name: 'New question' }).focus();
      await waitFor(() => {
        expect(answer).toBeDefined();
      });
      answer?.();
      expect(await screen.findByRole('button', { name: 'Cancel' })).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveFocus();
    });

    it('does not take the focus from an element that still has it', async () => {
      server.use(...aiRequestHandlers('running'));
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      renderWithApi(
        <>
          <button type="button">Close</button>
          <AskAi workspaceSlug={SLUG} />
        </>,
      );
      screen.getByRole('button', { name: 'Close' }).focus();
      expect(await screen.findByRole('button', { name: 'Cancel' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    });

    it('is loading again when returned to, whatever failed before', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      unreachableApi();
      window.sessionStorage.setItem(KEY, FIRST);
      render();
      await act(() => vi.advanceTimersByTimeAsync(12_000));
      expect(screen.getByRole('button', { name: 'Forget' })).toBeInTheDocument();
      press('New question');
      // The new read stays under way.
      server.use(http.get('*/api/ai/requests/:requestId', () => new Promise<never>(() => {})));
      press('Back to the earlier question');
      expect(screen.getByText('Loading your question')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Forget' })).not.toBeInTheDocument();
    });

    it('is reached among several', async () => {
      const up = unreachableApi();
      // Two were left already; a third is on screen.
      const third = AI_REQUEST_MOCK_ID.slice(0, -1) + '3';
      window.sessionStorage.setItem(KEY, FIRST);
      const { unmount } = render();
      press('New question');
      unmount();
      window.sessionStorage.setItem(KEY, SECOND);
      const second = render();
      press('New question');
      second.unmount();
      window.sessionStorage.setItem(KEY, third);
      render();
      press('New question');
      expect(back()).toHaveAccessibleName('Back to earlier questions (3)');

      // Still unknown: it goes to the end of the line, and the next one comes up.
      press(/^Back to/);
      expect(window.sessionStorage.getItem(KEY)).toBe(FIRST);
      press('New question');
      up();
      for (const id of [SECOND, third, FIRST]) {
        press(/^Back to/);
        expect(await screen.findByText(`Question ${id}`)).toBeInTheDocument();
        press('New question');
      }
      expect(back()).not.toBeInTheDocument();
    });

    it('stays there while a new one is asked, and cannot be opened over one being sent', async () => {
      unreachableApi();
      const post = holdAnswer(() =>
        HttpResponse.json({ ...aiRequestMock('done'), id: SECOND }, { status: 201 }),
      );
      server.use(http.post('*/api/ai/requests', post.handler));
      window.sessionStorage.setItem(KEY, FIRST);
      render();
      press('New question');
      await ask();
      await post.asked;
      expect(back()).toBeDisabled();
      server.use(
        http.get(`*/api/ai/requests/${SECOND}`, () =>
          HttpResponse.json({ ...aiRequestMock('done'), id: SECOND }),
        ),
      );
      act(() => {
        post.answer();
      });
      await screen.findByText('The answer is ready');
      expect(window.sessionStorage.getItem(KEY)).toBe(SECOND);
      press('New question');
      press(/^Back to/);
      expect(window.sessionStorage.getItem(KEY)).toBe(FIRST);
    });

    it('is forgotten when the session ends', async () => {
      unreachableApi();
      startTestSession();
      window.sessionStorage.setItem(KEY, FIRST);
      render();
      press('New question');
      expect(back()).toBeInTheDocument();
      await act(() => leaveFromAnotherTab());
      expect(back()).not.toBeInTheDocument();
      expect(window.sessionStorage).toHaveLength(0);
    });
  });

  it('creates one question when the answer to the first send was lost', async () => {
    const stored = new Set<string>();
    server.use(
      http.post('*/api/ai/requests', async ({ request }) => {
        const { clientRequestId } = (await request.json()) as { clientRequestId: string };
        const repeated = stored.has(clientRequestId);
        stored.add(clientRequestId);
        return repeated
          ? HttpResponse.json(aiRequestMock('queued'), { status: 201 })
          : HttpResponse.error();
      }),
      ...aiRequestHandlers('queued').slice(1),
    );
    render();
    const user = await ask();
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(stored.size).toBe(1);
  });

  it('says so at once when a question is asked offline, and keeps it', async () => {
    server.use(http.post('*/api/ai/requests', () => HttpResponse.error()));
    onlineManager.setOnline(false);
    render();
    await ask();

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t send the question');
    expect(screen.getByRole('textbox')).toHaveValue(QUESTION);
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('says so at once when a question is cancelled offline', async () => {
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
      http.post('*/api/ai/requests/:requestId/cancel', () => HttpResponse.error()),
    );
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    render();
    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    act(() => {
      onlineManager.setOnline(false);
    });
    await userEvent.click(cancel);

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t cancel');
    expect(screen.getByText('Preparing the answer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });

  describe('when the session ends', () => {
    const endings: [string, () => Promise<unknown>][] = [
      ['a sign-out here', () => signOut()],
      ['a sign-out in another tab', () => leaveFromAnotherTab()],
      [
        'an expired session',
        () => {
          // What a rejected refresh does.
          sessionStore.setState({ accessToken: undefined });
          return Promise.resolve();
        },
      ],
      [
        'a sign-in as somebody else',
        () => signIn({ email: 'bob@example.com', password: 'password-123' }),
      ],
    ];

    it.each(endings)('forgets the text and every question after %s', async (_name, end) => {
      server.use(
        http.post('*/api/auth/logout', () => HttpResponse.json({ ok: true })),
        http.post('*/api/ai/requests', () => rateLimited(150_000)),
      );
      startTestSession();
      const first = render();
      await ask();
      await screen.findByRole('alert');
      first.unmount();
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      window.sessionStorage.setItem('ai-panel:other', AI_REQUEST_MOCK_ID);
      window.sessionStorage.setItem('not-of-the-panel', 'stays');

      await act(async () => {
        await end();
      });

      expect(window.sessionStorage.getItem(KEY)).toBeNull();
      expect(window.sessionStorage.getItem('ai-panel:other')).toBeNull();
      expect(window.sessionStorage.getItem('not-of-the-panel')).toBe('stays');
      render();
      expect(screen.getByRole('textbox')).toHaveValue('');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('keeps the text and follows the running question through a token refresh', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let status: 'running' | 'done' = 'running';
      server.use(
        http.post('*/api/auth/refresh', () => HttpResponse.json({ accessToken: 'second-token' })),
        http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock(status))),
      );
      startTestSession();
      const other = renderWithApi(<AskAi workspaceSlug="other" />);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Half a question' } });
      other.unmount();
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      const { unmount } = render();
      await screen.findByText('Preparing the answer');

      await act(async () => {
        await expect(refreshAccessToken()).resolves.toBe('refreshed');
      });
      status = 'done';
      await act(() => vi.advanceTimersByTimeAsync(1500));
      expect(await screen.findByText('The answer is ready')).toBeInTheDocument();
      unmount();

      renderWithApi(<AskAi workspaceSlug="other" />);
      expect(screen.getByRole('textbox')).toHaveValue('Half a question');
    });

    async function cancelLate(respond: () => Response) {
      const cancel = holdAnswer(respond);
      server.use(
        http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
        http.post('*/api/ai/requests/:requestId/cancel', cancel.handler),
      );
      startTestSession();
      window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
      const { queryClient } = render();
      await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      await cancel.asked;
      return { queryClient, cancel, settled: lateMutation(queryClient) };
    }

    it('leaves the reads of the next account alone when a cancellation answers late', async () => {
      const { queryClient, cancel, settled } = await cancelLate(() =>
        HttpResponse.json(aiRequestMock('cancelled')),
      );
      await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn: true }));
      const cancelQueries = vi.spyOn(queryClient, 'cancelQueries');
      act(() => {
        cancel.answer();
      });
      await settled();
      expect(cancelQueries).not.toHaveBeenCalled();
    });

    it('starts no read for the next account when a cancellation fails late', async () => {
      const { queryClient, cancel, settled } = await cancelLate(() => HttpResponse.error());
      await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn: true }));
      const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
      act(() => {
        cancel.answer();
      });
      await settled();
      expect(invalidateQueries).not.toHaveBeenCalled();
    });

    it('drops a cancellation when the session ends while it stops the reads', async () => {
      const { queryClient, cancel, settled } = await cancelLate(() =>
        HttpResponse.json(aiRequestMock('cancelled')),
      );
      const reads = holdCancelQueries(queryClient);
      act(() => {
        cancel.answer();
      });
      await waitFor(() => {
        expect(reads.cancel).toHaveBeenCalled();
      });
      await act(() => leaveFromAnotherTab({ queryClient }));
      act(() => {
        reads.release();
      });
      await settled();
      expect(queryClient.getQueryData(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))).toBeUndefined();
    });
  });
});
