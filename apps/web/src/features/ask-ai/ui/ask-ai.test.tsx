import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_REQUEST_MOCK_ID, aiRequestHandlers, aiRequestMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import { getAiRequestGetQueryKey, sessionStore, signOut } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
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

const render = () => renderWithApi(<AskAi workspaceSlug={SLUG} />);

async function ask(user = userEvent.setup()) {
  await user.type(screen.getByRole('textbox', { name: 'Question' }), QUESTION);
  await user.click(screen.getByRole('button', { name: 'Send' }));
  return user;
}

describe('AskAi', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    resetAskDrafts();
    sessionStore.setState({ accessToken: undefined });
  });

  afterEach(() => {
    server.events.removeAllListeners();
    vi.useRealTimers();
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

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The AI limit for today is reached.',
    );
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

    await act(async () => {
      await signOut();
      queryClient.clear();
      answer();
    });
    await waitFor(() => {
      expect(answered).toBe(true);
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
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

    await act(async () => {
      await signOut();
      queryClient.clear();
      answer();
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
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

  /** What a sign-out in another tab and a rejected refresh do: the token goes, nothing else. */
  function loseSession(queryClient: { clear: () => void }) {
    sessionStore.setState({ accessToken: undefined });
    // SessionGate drops the cache of the account that lost access.
    queryClient.clear();
  }

  function hold() {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      held,
      release: () => {
        release();
      },
    };
  }

  it('keeps a late answer to a send from the account that signs in next', async () => {
    const post = hold();
    server.use(
      http.post('*/api/ai/requests', async () => {
        await post.held;
        return HttpResponse.json(aiRequestMock('queued'), { status: 201 });
      }),
    );
    sessionStore.setState({ accessToken: 'account-a' });
    const { queryClient } = render();
    await ask();

    act(() => {
      loseSession(queryClient);
      post.release();
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    act(() => {
      sessionStore.setState({ accessToken: 'account-b' });
    });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))).toBeUndefined();
  });

  it('keeps a late answer to a cancellation from the account that signs in next', async () => {
    const cancel = hold();
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('running'))),
      http.post('*/api/ai/requests/:requestId/cancel', async () => {
        await cancel.held;
        return HttpResponse.json({ ...aiRequestMock('cancelled'), question: 'Secret of A' });
      }),
    );
    sessionStore.setState({ accessToken: 'account-a' });
    window.sessionStorage.setItem(KEY, AI_REQUEST_MOCK_ID);
    const { queryClient, unmount } = render();
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    // The gate takes the pages away with the session.
    unmount();

    act(() => {
      loseSession(queryClient);
      cancel.release();
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    act(() => {
      sessionStore.setState({ accessToken: 'account-b' });
    });
    expect(queryClient.getQueryData(getAiRequestGetQueryKey(AI_REQUEST_MOCK_ID))).toBeUndefined();
  });

  it('keeps a late failure of a send from the account that signs in next', async () => {
    const post = hold();
    server.use(
      http.post('*/api/ai/requests', async () => {
        await post.held;
        return HttpResponse.error();
      }),
    );
    sessionStore.setState({ accessToken: 'account-a' });
    const first = render();
    await ask();
    first.unmount();

    act(() => {
      loseSession(first.queryClient);
      post.release();
    });
    await waitFor(() => {
      expect(first.queryClient.isMutating()).toBe(0);
    });
    sessionStore.setState({ accessToken: 'account-b' });
    render();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops an answer that arrives while a sign-out waits for the server', async () => {
    const post = hold();
    const logout = hold();
    server.use(
      http.post('*/api/ai/requests', async () => {
        await post.held;
        return HttpResponse.json(aiRequestMock('queued'), { status: 201 });
      }),
      http.post('*/api/auth/logout', async () => {
        await logout.held;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    sessionStore.setState({ accessToken: 'account-a' });
    const { queryClient } = render();
    await ask();

    let leaving = Promise.resolve();
    act(() => {
      leaving = signOut();
      post.release();
    });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    await act(async () => {
      logout.release();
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
    const post = hold();
    server.use(
      http.get('*/api/ai/requests/:requestId', () => HttpResponse.json(aiRequestMock('done'))),
      http.post('*/api/ai/requests', async () => {
        await post.held;
        return HttpResponse.json(aiRequestMock('done'), { status: 201 });
      }),
    );
    render();
    const user = await ask();
    await user.type(screen.getByRole('textbox'), ' And why?');
    act(() => {
      post.release();
    });
    await user.click(await screen.findByRole('button', { name: 'New question' }));
    expect(screen.getByRole('textbox')).toHaveValue(`${QUESTION} And why?`);
  });
});
