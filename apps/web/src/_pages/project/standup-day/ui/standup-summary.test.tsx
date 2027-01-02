import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StandupSummary } from '@app/contracts';
import { getSocket, getStandupGetRunQueryKey, getWorkspaceGetBySlugQueryKey } from '@/shared/api';
import { noStandupSummaryMock, standupSummaryMock } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { STANDUP_SUMMARY_POLL_LIMIT_MS, STANDUP_SUMMARY_POLL_MS } from '@/entities/standup';
import { StandupDay } from './standup-day';

const slug = 'my-team';
const key = 'WEB';
const runs = `/api/workspaces/${slug}/projects/${key}/standup/runs`;
const runUrl = `${runs}/2026-12-10`;
const summaryUrl = `${runUrl}/summary`;
const channelId = '019a8f00-0000-7000-8000-000000000101';
const rootId = '019a8f00-0000-7000-8000-000000000401';
const repliesUrl = `/api/channels/${channelId}/messages/${rootId}/replies`;
const progress = 'The search index is rebuilt and the results page is out.';

const run = {
  id: '019a8f00-0000-7000-8000-000000000310',
  localDate: '2026-12-10',
  questions: [{ id: '019a8f00-0000-7000-8000-000000000201', text: 'What did you do?' }],
  channelId: channelId as string | null,
  threadRootId: rootId as string | null,
  answerCount: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  myAnswer: null,
  canAnswer: true,
  participation: null,
};

const isSameKey = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function refusal(status: number, code: string, extra: object = {}) {
  return HttpResponse.json({ statusCode: status, code, message: code, ...extra }, { status });
}

type Respond = () => Response;

const answer =
  (summary: StandupSummary): Respond =>
  () =>
    HttpResponse.json(summary);

/** The day, its thread and its summary as the server holds them now. */
function serve(summary: StandupSummary = standupSummaryMock()) {
  const state: {
    run: typeof run;
    thread: Respond;
    summary: Respond;
    post: Respond;
    reads: number;
    posts: number;
  } = {
    run,
    thread: () => HttpResponse.json({ root: {}, replies: [], hasMore: false }),
    summary: answer(summary),
    post: () => HttpResponse.json(noStandupSummaryMock({ status: 'PENDING' }), { status: 202 }),
    reads: 0,
    posts: 0,
  };
  server.use(
    http.get(runUrl, () => HttpResponse.json(state.run)),
    http.get(repliesUrl, () => state.thread()),
    http.get(summaryUrl, () => {
      state.reads += 1;
      return state.summary();
    }),
    http.post(summaryUrl, () => {
      state.posts += 1;
      return state.post();
    }),
    http.get(`/api/workspaces/${slug}/members`, () => HttpResponse.json([])),
  );
  return state;
}

function show(aiAssistant = true) {
  return renderWithApi(
    <StandupDay
      workspaceSlug={slug}
      projectKey={key}
      localDate="2026-12-10"
      aiAssistant={aiAssistant}
    />,
  );
}

function receive(event: string, payload?: unknown) {
  act(() => {
    const socket = getSocket() as unknown as {
      listeners: (name: string) => ((data?: unknown) => void)[];
    };
    for (const listener of socket.listeners(event)) listener(payload);
  });
}

const replyEvent = {
  reply: {
    id: '019a8f00-0000-7000-8000-000000000601',
    channelId,
    authorId: '019a8f00-0000-7000-8000-000000000501',
    clientMsgId: '019a8f00-0000-7000-8000-000000000602',
    body: '',
    createdAt: '2026-12-10T01:00:00.000Z',
    version: 2,
    editedAt: null,
    deletedAt: '2026-12-10T02:00:00.000Z',
    deletedByModerator: false,
    parentId: rootId,
    threadSeq: 1,
  },
};

const heading = () => screen.queryByRole('heading', { name: 'AI summary' });
const findButton = (name: string) => screen.findByRole('button', { name });
/** The day is on screen and every request it made has been answered. */
async function settled(queryClient: { isFetching: () => number }) {
  await screen.findByRole('link', { name: 'Open the thread in the channel' });
  await screen.findByText('Nobody has answered yet.');
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

beforeEach(() => {
  startTestSession();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what is shown', () => {
  it('shows three headed lists with marks that open the answer, after the form', async () => {
    serve();
    show();

    expect(await screen.findByText(progress)).toBeInTheDocument();
    for (const name of ['Progress', 'Blockers', 'Help needed', 'Sources']) {
      expect(screen.getByRole('heading', { level: 3, name })).toBeInTheDocument();
    }
    const marks = screen.getAllByRole('link', { name: 'Source 1: Standup answer' });
    expect(marks[0]).toHaveAttribute('href', expect.stringContaining('thread=' + rootId));
    // Sources that cannot be opened are said to be so, not left out.
    const rows = within(screen.getByRole('list', { name: 'Sources' })).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent(/can’t open/);
    expect(rows[2]).toHaveTextContent(/deleted/i);
    // Nothing of the block comes before the form's button.
    const send = screen.getByRole('button', { name: 'Send' });
    expect(
      send.compareDocumentPosition(heading()!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeEnabled();
  });

  it('shows the text of a model as plain text', async () => {
    const plain = '**bold** [link](https://example.com) <b>x</b>';
    serve(
      standupSummaryMock({
        sections: { progress: [{ text: plain, sources: [1] }], blockers: [], helpNeeded: [] },
      }),
    );
    show();

    expect(await screen.findByText(plain)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'link' })).not.toBeInTheDocument();
    expect(screen.getAllByText('Nothing')).toHaveLength(2);
  });

  it('says when answers changed and when not all of them fitted', async () => {
    serve(standupSummaryMock({ stale: true, coverage: { answers: 5, covered: 3 } }));
    show();

    expect(
      await screen.findByText('Answers changed since this summary was made.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Only 3 of 5 answers fitted into this summary.')).toBeInTheDocument();
  });

  it('shows nothing for a day without a summary that cannot be asked for', async () => {
    const state = serve(noStandupSummaryMock({ canGenerate: false }));
    const { queryClient } = show();

    await settled(queryClient);
    expect(state.reads).toBe(1);
    expect(heading()).not.toBeInTheDocument();
  });

  it.each([
    ['the assistant is switched off', false, {}],
    ['the answers are hidden', true, { channelId: null, threadRootId: null }],
  ])('has no block and asks nothing when %s', async (_name, aiAssistant, change) => {
    const state = serve();
    state.run = { ...run, ...change };
    const { queryClient } = show(aiAssistant);

    if (state.run.channelId !== null) await settled(queryClient);
    else await screen.findByText(/so its answers are hidden/);
    expect(heading()).not.toBeInTheDocument();
    expect(state.reads).toBe(0);
  });

  it.each([
    [404, 'channel.not_found'],
    [403, 'access.forbidden'],
    [404, 'message.not_found'],
  ])('has no block and asks nothing when the thread is refused: %s %s', async (status, code) => {
    const state = serve();
    state.thread = () => refusal(status, code);
    show();

    await screen.findByText('Couldn’t load the answers');
    expect(heading()).not.toBeInTheDocument();
    expect(state.reads).toBe(0);
  });

  it('says nothing in a support session, and never asks again', async () => {
    const state = serve();
    state.summary = () => refusal(403, 'impersonation.forbidden');
    const { queryClient } = show();
    await settled(queryClient);
    // The page has taken the refusal in.
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    for (let turn = 0; turn < 3; turn += 1) {
      receive('thread:reply:updated', replyEvent);
      receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'NONE' });
      receive('connect');
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await queryClient.invalidateQueries();
      });
      await settled(queryClient);
    }
    focusManager.setFocused(undefined);

    expect(state.reads).toBe(1);
    expect(heading()).not.toBeInTheDocument();
  });

  it('says when it could not be read and reads it again on a press', async () => {
    const state = serve();
    state.summary = () => refusal(500, 'server.internal');
    show();

    expect(await screen.findByText('Couldn’t load the summary')).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'Try again' });
    state.summary = answer(standupSummaryMock());
    await userEvent.click(retry);

    expect(await screen.findByText(progress)).toBeInTheDocument();
    expect(screen.queryByText('Couldn’t load the summary')).not.toBeInTheDocument();
  });
});

describe('asking for one', () => {
  it('sends one request, waits on a disabled button and polls until it is ready', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = serve(noStandupSummaryMock());
    const held = holdAnswer(() =>
      HttpResponse.json(noStandupSummaryMock({ status: 'PENDING' }), { status: 202 }),
    );
    const { queryClient } = show();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTimeAsync });
    const button = await findButton('Summarize');

    server.use(http.post(summaryUrl, held.handler));
    state.summary = answer(noStandupSummaryMock({ status: 'PENDING', canGenerate: false }));
    await user.click(button);
    await user.click(button);
    await held.asked;
    expect(button).toHaveAccessibleName('Preparing…');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(screen.getByText('The summary is being prepared.')).toHaveAttribute('role', 'status');

    state.summary = answer(standupSummaryMock());
    await act(() => vi.advanceTimersByTimeAsync(STANDUP_SUMMARY_POLL_MS));

    expect(await screen.findByText(progress)).toBeInTheDocument();
    expect(screen.getByText('The summary is ready.')).toBeInTheDocument();
    // The same button, in the same place.
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBe(button);

    const reads = state.reads;
    await act(() => vi.advanceTimersByTimeAsync(3 * STANDUP_SUMMARY_POLL_MS));
    expect(state.reads).toBe(reads);
  });

  it('counts one request for a double press', async () => {
    const state = serve(noStandupSummaryMock());
    const held = holdAnswer(() => refusal(503, 'ai.disabled'));
    show();
    const button = await findButton('Summarize');
    server.use(
      http.post(summaryUrl, () => {
        state.posts += 1;
        return held.handler();
      }),
    );

    // As the api reads once the assistant is off.
    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));
    await userEvent.dblClick(button);
    await held.asked;
    held.answer();

    expect(await screen.findByText(/The AI assistant is switched off/)).toBeInTheDocument();
    expect(state.posts).toBe(1);
  });

  it.each([
    [503, 'ai.disabled', /The AI assistant is switched off/],
    [409, 'standup.summary_no_answers', /no answers on this day to summarize/],
    [409, 'standup.summary_unavailable', /channel is archived/],
  ])('keeps saying why a press was refused: %s %s', async (status, code, text) => {
    const state = serve(noStandupSummaryMock());
    state.post = () => refusal(status, code);
    const { queryClient } = show();
    const button = await findButton('Summarize');
    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));

    await userEvent.click(button);
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(heading()).toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // A browser drops the focus of a hidden button; jsdom does not.
    expect(button).not.toHaveClass('invisible');
    await userEvent.click(button);
    expect(state.posts).toBe(1);
  });

  it('keeps a refusal above the summary it did not replace, and drops it for a new one', async () => {
    const state = serve();
    state.post = () => refusal(503, 'service.unavailable');
    show();
    await userEvent.click(await findButton('Regenerate'));
    expect(await screen.findByText(/service is temporarily unavailable/)).toBeInTheDocument();
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    expect(screen.getByText(/service is temporarily unavailable/)).toBeInTheDocument();

    state.summary = answer(standupSummaryMock({ generatedAt: '2026-12-10T10:00:00.000Z' }));
    receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'READY' });

    await waitFor(() => {
      expect(screen.queryByText(/service is temporarily unavailable/)).not.toBeInTheDocument();
    });
    expect(screen.getByText(progress)).toBeInTheDocument();
  });

  it.each([
    [503, 'service.unavailable', {}, /service is temporarily unavailable/],
    [429, 'request.rate_limited', { retryAfterMs: 90_000 }, /You can ask again in/],
  ])(
    'says why a press was refused below every link, and says so by the button: %s %s',
    async (status, code, extra, text) => {
      const state = serve();
      state.post = () => refusal(status, code, extra);
      show();
      const button = await findButton('Regenerate');
      await userEvent.click(button);

      const said = await screen.findByText(text);
      const links = within(heading()!.closest('section')!).getAllByRole('link');
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        expect(link.compareDocumentPosition(said)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      }
      const note = screen.getByText('See the message below.');
      expect(note).toHaveAttribute('role', 'status');
      expect(button.compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    },
  );

  it('ai.disabled re-reads the workspace details once (UL-419)', async () => {
    const state = serve(noStandupSummaryMock());
    state.post = () => refusal(503, 'ai.disabled');
    const { queryClient } = show();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await userEvent.click(await findButton('Summarize'));
    await screen.findByText(/switched off/);

    const workspace = getWorkspaceGetBySlugQueryKey(slug);
    expect(
      invalidate.mock.calls.filter(([filter]) => isSameKey(filter?.queryKey, workspace)),
    ).toHaveLength(1);
  });

  it('points to no message below when nothing stands between it and the button', async () => {
    const state = serve(noStandupSummaryMock());
    state.post = () => refusal(503, 'ai.disabled');
    show();
    await userEvent.click(await findButton('Summarize'));

    expect(await screen.findByText(/switched off/)).toBeInTheDocument();
    expect(screen.queryByText('See the message below.')).not.toBeInTheDocument();
  });

  it('keeps why a press was refused when the same summary comes back after a failed read', async () => {
    const state = serve();
    state.post = () => refusal(503, 'ai.disabled');
    show();
    await userEvent.click(await findButton('Regenerate'));
    expect(await screen.findByText(/switched off/)).toBeInTheDocument();

    const event = { projectId: run.id, localDate: '2026-12-10', status: 'READY' };
    state.summary = () => HttpResponse.error();
    receive('standup:summary', event);
    expect(await screen.findByText('Couldn’t load the summary')).toBeInTheDocument();
    state.summary = answer(standupSummaryMock());
    receive('standup:summary', event);

    // The second event's read waits its turn.
    expect(await screen.findByText(progress, undefined, { timeout: 4_000 })).toBeInTheDocument();
    expect(screen.getByText(/switched off/)).toBeInTheDocument();
  });

  it.each(['the next press', 'another day'])(
    'drops a rate limit’s alert under a newer summary; its wait line stays until %s',
    async (leaves) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const state = serve();
      state.post = () => refusal(429, 'request.rate_limited', { retryAfterMs: 90_000 });
      const { queryClient, rerender } = show();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTimeAsync });
      const button = await findButton('Regenerate');
      await user.click(button);
      expect(await screen.findByText('You have asked too many questions.')).toBeInTheDocument();

      state.summary = answer(standupSummaryMock({ generatedAt: '2026-12-10T10:00:00.000Z' }));
      receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'READY' });
      await act(() => vi.advanceTimersByTimeAsync(3_000));

      await waitFor(() => {
        expect(screen.queryByText('You have asked too many questions.')).not.toBeInTheDocument();
      });
      expect(screen.getByText('You can ask again in 2 minutes.')).toBeInTheDocument();
      expect(screen.getByText('See the message below.')).toBeInTheDocument();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await user.click(button);
      expect(state.posts).toBe(1);

      await act(() => vi.advanceTimersByTimeAsync(90_000));
      // The line stays, so that nothing under it moves by itself.
      expect(screen.getByText('You can ask again now.')).toBeInTheDocument();
      expect(button).not.toHaveAttribute('aria-disabled');

      if (leaves === 'the next press') {
        state.post = () =>
          HttpResponse.json(noStandupSummaryMock({ status: 'PENDING' }), { status: 202 });
        await user.click(button);
      } else {
        const other = {
          ...run,
          id: '019a8f00-0000-7000-8000-000000000311',
          localDate: '2026-12-11',
        };
        server.use(
          http.get(`${runs}/2026-12-11`, () => HttpResponse.json(other)),
          http.get(`${runs}/2026-12-11/summary`, () => HttpResponse.json(standupSummaryMock())),
        );
        queryClient.setQueryData(getStandupGetRunQueryKey(slug, key, other.localDate), other);
        rerender(
          <StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-11" aiAssistant />,
        );
        await findButton('Regenerate');
      }
      await waitFor(() => {
        expect(screen.queryByText(/You can ask again/)).not.toBeInTheDocument();
      });
    },
  );

  it('stays preparing when an event replaces the read after the press', async () => {
    const state = serve();
    const { queryClient } = show();
    const button = await findButton('Regenerate');
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    const held = holdAnswer(() =>
      HttpResponse.json(standupSummaryMock({ status: 'PENDING', canGenerate: false })),
    );
    server.use(http.get(summaryUrl, held.handler));

    await userEvent.click(button);
    await held.asked;
    receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'PENDING' });
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(button).toHaveAccessibleName('Preparing…');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(state.posts).toBe(1);
    held.answer();
  });

  it('stops polling a summary that stays preparing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = serve(noStandupSummaryMock({ status: 'PENDING', canGenerate: false }));
    show();
    await screen.findByText('The summary is being prepared.');

    await act(() => vi.advanceTimersByTimeAsync(STANDUP_SUMMARY_POLL_LIMIT_MS + 10_000));
    const reads = state.reads;
    expect(reads).toBeGreaterThan(100);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(state.reads).toBe(reads);
  });

  it('shows what the api says after 15 minutes, with no event of the lost start', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = serve(noStandupSummaryMock({ status: 'PENDING', canGenerate: false }));
    show();
    await screen.findByText('The summary is being prepared.');
    const lost = Date.now() + 15 * 60_000;
    state.summary = () =>
      HttpResponse.json(
        Date.now() < lost
          ? noStandupSummaryMock({ status: 'PENDING', canGenerate: false })
          : noStandupSummaryMock({ status: 'ERROR', error: 'ai.generation_failed' }),
      );

    await act(() => vi.advanceTimersByTimeAsync(15 * 60_000 + STANDUP_SUMMARY_POLL_MS));

    expect(await screen.findByRole('button', { name: 'Try again' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(screen.queryByText('The summary is being prepared.')).not.toBeInTheDocument();
  });

  it('goes on polling after a poll that failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = serve(noStandupSummaryMock({ status: 'PENDING', canGenerate: false }));
    show();
    await screen.findByText('The summary is being prepared.');

    state.summary = () => refusal(500, 'server.internal');
    await act(() => vi.advanceTimersByTimeAsync(STANDUP_SUMMARY_POLL_MS));
    await screen.findByText('Couldn’t load the summary');
    state.summary = answer(standupSummaryMock());
    await act(() => vi.advanceTimersByTimeAsync(STANDUP_SUMMARY_POLL_MS));

    expect(await screen.findByText(progress)).toBeInTheDocument();
  });

  /** A press whose `202` finds nothing read: the read made meanwhile has failed. */
  async function acceptedWithNothingRead() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = serve(noStandupSummaryMock());
    const held = holdAnswer(() =>
      HttpResponse.json(noStandupSummaryMock({ status: 'PENDING' }), { status: 202 }),
    );
    const { queryClient } = show();
    const button = await findButton('Summarize');
    server.use(http.post(summaryUrl, held.handler));
    await userEvent.click(button, { advanceTimers: vi.advanceTimersByTimeAsync });
    await held.asked;
    state.summary = () => HttpResponse.error();
    receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'PENDING' });
    await screen.findByText('Couldn’t load the summary');
    const reads = state.reads;
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(state.reads).toBe(reads + 1);
    return state;
  }
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('polls for an accepted start of which nothing could be read', async () => {
    const state = await acceptedWithNothingRead();
    expect(screen.queryByText(progress)).not.toBeInTheDocument();

    state.summary = answer(standupSummaryMock());
    await wait(STANDUP_SUMMARY_POLL_MS);

    expect(await screen.findByText(progress)).toBeInTheDocument();
  });

  it('stops that polling after 15 minutes', async () => {
    const state = await acceptedWithNothingRead();

    await wait(STANDUP_SUMMARY_POLL_LIMIT_MS + 10_000);
    const reads = state.reads;
    expect(reads).toBeGreaterThan(100);
    await wait(60_000);

    expect(state.reads).toBe(reads);
  });

  it.each([
    ['a read says there is nothing to wait for', answer(noStandupSummaryMock())],
    ['a read is refused', () => refusal(404, 'project.not_found')],
  ])('forgets an accepted start once %s', async (_name, next) => {
    const state = await acceptedWithNothingRead();
    state.summary = next;
    await wait(STANDUP_SUMMARY_POLL_MS);
    await waitFor(() => {
      expect(screen.queryByText('Couldn’t load the summary')).not.toBeInTheDocument();
    });

    state.summary = () => HttpResponse.error();
    receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'NONE' });
    await wait(3_000);
    const reads = state.reads;
    await wait(60_000);

    expect(state.reads).toBe(reads);
  });

  it('forgets a lost answer once the summary is seen being made', async () => {
    const state = serve(noStandupSummaryMock());
    state.post = () => HttpResponse.error();
    show();
    const button = await findButton('Summarize');
    state.summary = answer(noStandupSummaryMock({ status: 'PENDING', canGenerate: false }));

    await userEvent.click(button);

    expect(await screen.findByText('The summary is being prepared.')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText(/Couldn’t confirm/)).not.toBeInTheDocument();
    });
  });

  it('lets a start that was not queued be pressed again', async () => {
    const state = serve(noStandupSummaryMock());
    state.post = () => refusal(503, 'service.unavailable');
    show();
    const button = await findButton('Summarize');
    state.summary = answer(noStandupSummaryMock({ status: 'PENDING', canGenerate: false }));

    await userEvent.click(button);
    await waitFor(() => {
      expect(button).toHaveAccessibleName('Try again');
    });
    expect(button).not.toHaveAttribute('aria-disabled');
    await userEvent.click(button);

    await waitFor(() => {
      expect(state.posts).toBe(2);
    });
  });

  it('keeps the old summary while a new one is made', async () => {
    const state = serve();
    show();
    const button = await findButton('Regenerate');
    state.summary = answer(standupSummaryMock({ status: 'PENDING', canGenerate: false }));

    await userEvent.click(button);

    expect(await screen.findByText('Preparing a new summary.')).toBeInTheDocument();
    expect(screen.getByText(progress)).toBeInTheDocument();
    expect(button).toHaveAccessibleName('Preparing…');
  });

  it('shows no text of the POST’s body while the summary is read again', async () => {
    const state = serve();
    const body = 'Text only the answer to the press carries.';
    state.post = () =>
      HttpResponse.json(
        standupSummaryMock({
          status: 'PENDING',
          sections: { progress: [{ text: body, sources: [1] }], blockers: [], helpNeeded: [] },
        }),
        { status: 202 },
      );
    show();
    const button = await findButton('Regenerate');
    const held = holdAnswer(() =>
      HttpResponse.json(standupSummaryMock({ status: 'PENDING', canGenerate: false })),
    );
    server.use(http.get(summaryUrl, held.handler));

    await userEvent.click(button);
    await held.asked;

    // The status of the answer is taken, and shown before the read ends.
    expect(await screen.findByText('Preparing a new summary.')).toBeInTheDocument();
    expect(screen.getByText(progress)).toBeInTheDocument();
    expect(screen.queryByText(body)).not.toBeInTheDocument();
    held.answer();
  });

  it('does not show what the answer to the press carries', async () => {
    const state = serve();
    show();
    const button = await findButton('Regenerate');
    // Read after the press: the summary is gone. The late answer still has the old one.
    state.summary = answer(noStandupSummaryMock());
    state.post = () =>
      HttpResponse.json(standupSummaryMock({ status: 'PENDING' }), { status: 202 });

    await userEvent.click(button);

    expect(
      await screen.findByText('Answers changed while the summary was being made.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(progress)).not.toBeInTheDocument();
    expect(button).toHaveAccessibleName('Summarize');
  });

  it('shows the error of the last try and offers another', async () => {
    const state = serve(standupSummaryMock({ status: 'ERROR', error: 'ai.provider_timeout' }));
    show();

    expect(await screen.findByText(/did not answer in time/)).toBeInTheDocument();
    expect(screen.getByText(progress)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => {
      expect(state.posts).toBe(1);
    });
  });

  it('shows the wait of the rate limit and takes a press after it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = serve(noStandupSummaryMock());
    state.post = () => refusal(429, 'request.rate_limited', { retryAfterMs: 90_000 });
    show();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTimeAsync });
    const button = await findButton('Summarize');

    await user.click(button);
    expect(await screen.findByText('You can ask again in 2 minutes.')).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.click(button);
    expect(state.posts).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(91_000));
    expect(await screen.findByText('You can ask again now.')).toBeInTheDocument();
    await user.click(button);
    await waitFor(() => {
      expect(state.posts).toBe(2);
    });
  });

  it.each([
    ['ai.quota_exhausted', /limit is reached for now/],
    ['ai.token_budget_exhausted', /Your AI budget for today is spent/],
    ['ai.workspace_token_budget_exhausted', /workspace’s AI budget/],
    ['ai.daily_requests_exhausted', /your limit of AI requests/],
    ['ai.workspace_daily_requests_exhausted', /workspace has reached its limit/],
  ])('says until when %s lasts', async (code, text) => {
    const state = serve(noStandupSummaryMock());
    state.post = () =>
      refusal(429, code, { resetAt: new Date(Date.now() + 3_600_000).toISOString() });
    show();

    await userEvent.click(await findButton('Summarize'));

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Summarize' })).not.toHaveAttribute('aria-disabled');
  });

  it('says a lost answer is not confirmed and takes another press', async () => {
    const state = serve(noStandupSummaryMock());
    state.post = () => HttpResponse.error();
    show();

    await userEvent.click(await findButton('Summarize'));

    expect(await screen.findByText(/Couldn’t confirm/)).toBeInTheDocument();
    state.post = () =>
      HttpResponse.json(noStandupSummaryMock({ status: 'PENDING' }), { status: 202 });
    await userEvent.click(screen.getByRole('button', { name: 'Summarize' }));
    await waitFor(() => {
      expect(state.posts).toBe(2);
    });
  });
});

describe('what must go', () => {
  it('shows no text of the last visit while the day is read again', async () => {
    const state = serve();
    const first = show();
    await screen.findByText(progress);
    first.unmount();
    const held = holdAnswer(() => state.summary());
    server.use(http.get(summaryUrl, held.handler));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    renderWithApi(
      <StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-10" aiAssistant />,
      { queryClient: first.queryClient },
    );
    await held.asked;

    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(screen.queryByText(progress)).not.toBeInTheDocument();
    held.answer();
    expect(await screen.findByText(progress)).toBeInTheDocument();
  });

  it('keeps one form for the day shown, when both days come from the cache', async () => {
    const errors = vi.spyOn(console, 'error');
    const other = { ...run, id: '019a8f00-0000-7000-8000-000000000311', localDate: '2026-12-11' };
    serve(noStandupSummaryMock());
    server.use(
      http.get(`${runs}/2026-12-11`, () => HttpResponse.json(other)),
      http.get(`${runs}/2026-12-11/summary`, () => HttpResponse.json(noStandupSummaryMock())),
    );
    const { queryClient, rerender } = show();
    await userEvent.type(await screen.findByRole('textbox'), 'day ten');
    await findButton('Summarize');
    queryClient.setQueryData(getStandupGetRunQueryKey(slug, key, other.localDate), other);

    rerender(
      <StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-11" aiAssistant />,
    );
    await findButton('Summarize');

    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(errors).not.toHaveBeenCalled();
  });

  it.each([
    ['a deleted answer', 'thread:reply:deleted', replyEvent],
    ['an edited answer', 'thread:reply:updated', replyEvent],
    [
      'its own event',
      'standup:summary',
      { projectId: run.id, localDate: '2026-12-10', status: 'NONE' },
    ],
    ['a reconnect', 'connect', undefined],
  ])('reads the summary again after %s and drops what is gone', async (_name, event, payload) => {
    const state = serve();
    show();
    await screen.findByText(progress);

    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));
    receive(event, payload);

    await waitFor(
      () => {
        expect(screen.queryByText(progress)).not.toBeInTheDocument();
      },
      { timeout: 4_000 },
    );
    expect(heading()).not.toBeInTheDocument();
  });

  it('does not trust a first read that started before an edit', async () => {
    const state = serve();
    const held = holdAnswer(() => HttpResponse.json(standupSummaryMock()));
    server.use(http.get(summaryUrl, held.handler, { once: true }));
    const { queryClient } = show();
    await held.asked;

    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));
    receive('thread:reply:deleted', replyEvent);
    await waitFor(() => {
      expect(state.reads).toBe(1);
    });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.queryByText(progress)).not.toBeInTheDocument();
    expect(heading()).not.toBeInTheDocument();
  });

  it('reads the summary again after the own answer is sent, with no event', async () => {
    const state = serve();
    server.use(
      http.put(`${runUrl}/answer`, () =>
        HttpResponse.json({
          messageId: '019a8f00-0000-7000-8000-000000000601',
          version: 2,
          answers: [{ questionId: run.questions[0]!.id, text: 'Done' }],
          updatedAt: '2026-12-10T02:00:00.000Z',
        }),
      ),
    );
    show();
    await screen.findByText(progress);

    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));
    await userEvent.type(screen.getByRole('textbox'), 'Done');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(screen.queryByText(progress)).not.toBeInTheDocument();
    });
  });

  it('does not trust a first read that started before the own answer was saved', async () => {
    const state = serve();
    server.use(
      http.put(`${runUrl}/answer`, () =>
        HttpResponse.json({
          messageId: '019a8f00-0000-7000-8000-000000000601',
          version: 2,
          answers: [{ questionId: run.questions[0]!.id, text: 'Done' }],
          updatedAt: '2026-12-10T02:00:00.000Z',
        }),
      ),
    );
    const held = holdAnswer(() => HttpResponse.json(standupSummaryMock()));
    server.use(http.get(summaryUrl, held.handler, { once: true }));
    const { queryClient } = show();
    await held.asked;

    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));
    await userEvent.type(await screen.findByRole('textbox'), 'Done');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    held.answer();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.queryByText(progress)).not.toBeInTheDocument();
    expect(state.reads).toBe(1);
  });

  it('ignores the event of another day', async () => {
    const state = serve();
    const { queryClient } = show();
    await screen.findByText(progress);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    receive('standup:summary', { projectId: run.id, localDate: '2026-12-09', status: 'NONE' });

    expect(queryClient.isFetching()).toBe(0);
    expect(state.reads).toBe(1);
  });

  it('drops the old text when the read after a reconnect fails', async () => {
    const state = serve();
    show();
    await screen.findByText(progress);

    state.summary = () => refusal(500, 'server.internal');
    receive('connect');

    expect(
      await screen.findByText('Couldn’t load the summary', {}, { timeout: 4_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(progress)).not.toBeInTheDocument();
  });

  it.each([
    ['channel:removed', { workspaceSlug: slug, channelIds: [channelId] }],
    ['project:removed', { workspaceSlug: slug, projectKey: key }],
  ])('takes the summary off at %s, before any answer', async (event, payload) => {
    serve();
    show();
    await screen.findByText(progress);
    const held = holdAnswer(() => refusal(404, 'standup.run_not_found'));
    server.use(
      http.get(summaryUrl, held.handler),
      http.get(runUrl, held.handler),
      http.get(repliesUrl, held.handler),
    );

    receive(event, payload);

    // Every read is held: what goes, goes without an answer.
    await waitFor(() => {
      expect(screen.queryByText(progress)).not.toBeInTheDocument();
    });
    held.answer();
  });

  it('brings nothing old back after a refusal, whatever fails next', async () => {
    const state = serve();
    const { queryClient } = show();
    await screen.findByText(progress);

    state.summary = () => refusal(404, 'project.not_found');
    receive('standup:summary', { projectId: run.id, localDate: '2026-12-10', status: 'NONE' });
    await waitFor(() => {
      expect(heading()).not.toBeInTheDocument();
    });

    state.summary = () => HttpResponse.error();
    await act(() => queryClient.refetchQueries());
    expect(screen.queryByText(progress)).not.toBeInTheDocument();
  });

  it('takes the summary off after a press is refused', async () => {
    const state = serve();
    show();
    const button = await findButton('Regenerate');
    state.post = () => refusal(404, 'standup.run_not_found');
    state.summary = () => refusal(404, 'standup.run_not_found');

    await userEvent.click(button);

    await waitFor(() => {
      expect(heading()).not.toBeInTheDocument();
    });
    // The focus was on the button that went away.
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('keeps nothing of the block, nor why, when a press finds the channel closed', async () => {
    const state = serve(noStandupSummaryMock());
    state.post = () => refusal(404, 'standup.run_not_found');
    const { queryClient } = show();
    const button = await findButton('Summarize');
    // What the api reads for a closed channel.
    state.summary = answer(noStandupSummaryMock({ canGenerate: false }));

    await userEvent.click(button);
    await waitFor(() => {
      expect(state.reads).toBe(2);
    });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    await waitFor(() => {
      expect(heading()).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says why when a press finds the right to write gone and the answers still readable', async () => {
    const state = serve();
    const { queryClient } = show();
    const button = await findButton('Regenerate');
    state.post = () => refusal(403, 'access.forbidden');
    const held = holdAnswer(() => HttpResponse.json(noStandupSummaryMock({ canGenerate: false })));
    server.use(http.get(summaryUrl, held.handler));

    await userEvent.click(button);
    await held.asked;
    // The old text is off before the next read, and the focus has not moved.
    expect(screen.queryByText(progress)).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleName('Summarize');
    held.answer();

    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(await screen.findByText('You do not have permission to do this.')).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    expect(screen.queryByText(progress)).not.toBeInTheDocument();
    await userEvent.click(button);
    expect(state.posts).toBe(1);
  });

  it('keeps nothing of the block when a 403 of a press is a 403 of the read too', async () => {
    const state = serve();
    show();
    const button = await findButton('Regenerate');
    state.post = () => refusal(403, 'access.forbidden');
    state.summary = () => refusal(403, 'access.forbidden');

    await userEvent.click(button);

    await waitFor(() => {
      expect(heading()).not.toBeInTheDocument();
    });
    expect(screen.queryByText('You do not have permission to do this.')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('shows nothing of a press of one day on another', async () => {
    const state = serve(noStandupSummaryMock());
    const held = holdAnswer(() => refusal(429, 'request.rate_limited', { retryAfterMs: 90_000 }));
    const other = { ...run, id: '019a8f00-0000-7000-8000-000000000311', localDate: '2026-12-11' };
    const { queryClient, rerender } = show();
    const button = await findButton('Summarize');
    // The other day was open before: it comes from the cache, with no loading screen between.
    queryClient.setQueryData(getStandupGetRunQueryKey(slug, key, other.localDate), other);
    server.use(
      http.post(summaryUrl, held.handler),
      http.get(`${runs}/2026-12-11`, () => HttpResponse.json(other)),
      http.get(`${runs}/2026-12-11/summary`, () => HttpResponse.json(noStandupSummaryMock())),
    );
    await userEvent.click(button);
    await held.asked;

    rerender(
      <StandupDay workspaceSlug={slug} projectKey={key} localDate="2026-12-11" aiAssistant />,
    );
    expect(await findButton('Summarize')).not.toHaveAttribute('aria-disabled');
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(screen.queryByText(/You can ask again/)).not.toBeInTheDocument();
    expect(screen.queryByText('You have asked too many questions.')).not.toBeInTheDocument();
    expect(state.posts).toBe(0);
  });

  it('writes and reads nothing for a start answered after the session ended', async () => {
    const state = serve(noStandupSummaryMock());
    const held = holdAnswer(() =>
      HttpResponse.json(noStandupSummaryMock({ status: 'PENDING' }), { status: 202 }),
    );
    const { queryClient } = show();
    const button = await findButton('Summarize');
    server.use(http.post(summaryUrl, held.handler));
    await userEvent.click(button);
    await held.asked;
    const reads = state.reads;

    await act(() => leaveFromAnotherTab());
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(state.reads).toBe(reads);
    expect(screen.queryByText('The summary is being prepared.')).not.toBeInTheDocument();
  });

  it('writes nothing when the session ends while the older read is cancelled', async () => {
    serve(noStandupSummaryMock());
    const { queryClient } = show();
    const button = await findButton('Summarize');
    const written = vi.spyOn(queryClient, 'setQueryData');
    const { cancel, release } = holdCancelQueries(queryClient);
    await userEvent.click(button);
    await waitFor(() => {
      expect(cancel).toHaveBeenCalled();
    });

    await act(() => leaveFromAnotherTab());
    release();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(written).not.toHaveBeenCalled();
  });

  it('reads nothing again for a press whose session has ended', async () => {
    const state = serve(noStandupSummaryMock());
    const held = holdAnswer(() => refusal(503, 'service.unavailable'));
    const { queryClient } = show();
    const button = await findButton('Summarize');
    server.use(http.post(summaryUrl, held.handler));
    await userEvent.click(button);
    await held.asked;
    const reads = state.reads;

    await act(() => leaveFromAnotherTab());
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(state.reads).toBe(reads);
  });

  it('shows no wait to a session that has ended', async () => {
    serve(noStandupSummaryMock());
    const held = holdAnswer(() => refusal(429, 'request.rate_limited', { retryAfterMs: 90_000 }));
    const { queryClient } = show();
    const button = await findButton('Summarize');
    server.use(http.post(summaryUrl, held.handler));
    await userEvent.click(button);
    await held.asked;

    await act(() => leaveFromAnotherTab());
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });

    expect(screen.queryByText(/You can ask again/)).not.toBeInTheDocument();
  });
});
