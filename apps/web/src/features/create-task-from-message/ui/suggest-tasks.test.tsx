import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AiTaskDraft, CreateTaskRequest } from '@app/contracts';
import {
  aiQuotaExhaustedMock,
  aiRequestHandlers,
  aiRequestMock,
  aiTaskDraftsHandlers,
} from '@/shared/api-mocks';
import { getAiRequestGetQueryKey, getTaskListAssigneesQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import { useAiOffered } from '@/entities/workspace';
import { resetThreadDrafts } from '../model/task-drafts-store';
import { SETTLED_PRESS_GUARD_MS } from './draft-task-row';
import { SuggestTasks } from './suggest-tasks';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));

const SLUG = 'team';
const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';
const OTHER_ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876ec2';
const REQUEST = '019a8f00-0000-7000-8000-000000000a01';
const ANN = { id: '0198e99f-5b4d-4b3f-b58f-0e675c876ea1', name: 'Ann' };
const GONE = '0198e99f-5b4d-4b3f-b58f-0e675c876ea9';
const TASKS = `/api/workspaces/${SLUG}/projects/WEB/tasks`;

const draft = (title: string, assigneeId: string | null = null): AiTaskDraft => ({
  title,
  description: `About ${title}`,
  assigneeId,
});
const FIVE = ['One', 'Two', 'Three', 'Four', 'Five'].map((title) => draft(title));

const refusal = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: code, error: 'Error' }, { status });

type Created = Required<CreateTaskRequest>;

/**
 * The api with a finished request behind the button. `answer` may replace the answer to one
 * `POST` of a task. Returns what was asked of it.
 */
function useApi(
  drafts: AiTaskDraft[] | null,
  answer: (body: Created, attempt: number) => Response | undefined = () => undefined,
) {
  const requests: unknown[] = [];
  const stored = new Map<string, object>();
  const created: Created[] = [];
  const patched: { key: string; body: unknown }[] = [];
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, () => HttpResponse.json([ANN])),
    http.post('/api/ai/requests', async ({ request }) => {
      const body = (await request.json()) as { scope: unknown };
      requests.push(body);
      // Finished at once: no test here waits for a poll.
      const id = REQUEST.slice(0, -1) + String(requests.length);
      stored.set(id, {
        ...aiRequestMock('done'),
        id,
        kind: 'TASKS',
        scope: body.scope,
        result: drafts && { text: 'x', sufficient: true, citations: [], taskDrafts: drafts },
      });
      return HttpResponse.json(stored.get(id), { status: 201 });
    }),
    http.get('/api/ai/requests/:id', ({ params }) =>
      HttpResponse.json(stored.get(String(params.id))),
    ),
    http.post(TASKS, async ({ request }) => {
      const body = (await request.json()) as Created;
      created.push(body);
      const attempt = created.filter(({ title }) => title === body.title).length;
      return (
        answer(body, attempt) ??
        HttpResponse.json(
          { key: `WEB-${String(created.length)}`, title: body.title, status: 'TODO', version: 1 },
          { status: 201 },
        )
      );
    }),
    http.patch(`${TASKS}/:key`, async ({ request, params }) => {
      patched.push({ key: String(params.key), body: await request.json() });
      return HttpResponse.json({});
    }),
  );
  return { requests, created, patched, titles: () => created.map(({ title }) => title) };
}

const onCreated = vi.fn();

interface ThreadProps {
  rootId?: string;
  isOffered?: boolean;
  shownTo?: string | null;
}

function Thread({ rootId = ROOT, isOffered = true, shownTo = null }: ThreadProps) {
  const ref = useRef<HTMLElement>(null);
  return (
    <aside ref={ref} tabIndex={-1} aria-label="Thread">
      <SuggestTasks
        key={rootId}
        workspaceSlug={SLUG}
        channelId={CHANNEL}
        rootId={rootId}
        projectKey="WEB"
        isOffered={isOffered}
        isRefused={false}
        shownTo={shownTo}
        onCreated={onCreated}
        onClosed={() => ref.current?.focus()}
      />
    </aside>
  );
}

/** A thread whose props a test can change from outside, as the channel page does. */
function renderThread() {
  let set: (props: ThreadProps & { isMounted?: boolean }) => void = () => undefined;
  function Page() {
    const [state, setState] = useState<ThreadProps & { isMounted?: boolean }>({});
    const { isMounted = true, ...props } = state;
    set = setState;
    return isMounted ? <Thread {...props} /> : null;
  }
  const view = renderWithApi(<Page />);
  return {
    ...view,
    set: (props: Parameters<typeof set>[0]) => {
      act(() => {
        set(props);
      });
    },
  };
}

const user = userEvent.setup();
const openButton = () => screen.getByRole('button', { name: 'Suggest tasks' });
const open = () => user.click(openButton());
const close = async () => {
  await user.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
};
const status = () => {
  const element = document.querySelector<HTMLElement>('[data-slot="ai-drafts-status"]');
  if (!element) throw new Error('The window is closed');
  return element;
};
const row = (number: number) => screen.getByRole('group', { name: `Task ${String(number)}` });
const titleOf = (number: number) => within(row(number)).getByLabelText('Title');
const createButton = () => screen.getByRole('button', { name: 'Create' });

/** Opens the window on the form, ready to create. */
async function openForm() {
  await open();
  await screen.findByRole('group', { name: 'Task 1' });
  await waitFor(() => {
    expect(createButton()).toBeEnabled();
  });
}

/** "Send again" ignores the pointer right after a run; this is somebody who has read the row. */
const realNow = performance.now.bind(performance);
let settledMs = 0;
const letSettle = () => {
  settledMs += SETTLED_PRESS_GUARD_MS;
  vi.spyOn(performance, 'now').mockImplementation(() => realNow() + settledMs);
};

/** Opens the window again on a form where maybe nothing is left to create. */
async function reopenForm() {
  await open();
  await screen.findByRole('group', { name: 'Task 1' });
}

const setOnline = (isOnline: boolean) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(isOnline);
  // React Query holds back what does not ask to run offline.
  onlineManager.setOnline(isOnline);
};

beforeEach(() => {
  // jsdom does not implement it.
  Element.prototype.scrollIntoView = vi.fn();
  resetThreadDrafts();
  vi.mocked(toast).mockClear();
  onCreated.mockClear();
  startTestSession();
});

afterEach(() => {
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
});

describe('the request for drafts', () => {
  it('asks about the thread and shows its place in the queue, then that it is running', async () => {
    server.use(...aiRequestHandlers('running'));
    const bodies: unknown[] = [];
    onTestFinished(() => {
      server.events.removeAllListeners();
    });
    server.events.on('request:start', ({ request }) => {
      if (request.method === 'POST')
        void request
          .clone()
          .json()
          .then((body) => bodies.push(body));
    });
    renderThread();
    await open();

    expect(await screen.findByText('Position in the queue: 3')).toBeInTheDocument();
    expect(status()).toHaveFocus();
    expect(bodies).toEqual([
      {
        kind: 'TASKS',
        scope: {
          type: 'THREAD',
          workspaceSlug: SLUG,
          channelId: CHANNEL,
          rootMessageId: ROOT,
        },
        clientRequestId: expect.any(String) as string,
      },
    ]);
    expect(
      await screen.findByText('Looking for tasks in the discussion', undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it('opens the form when a poll brings the drafts', async () => {
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, () => HttpResponse.json([])),
      ...aiTaskDraftsHandlers(FIVE),
    );
    renderThread();
    await open();
    expect(
      await screen.findByRole('group', { name: 'Task 5' }, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(status()).toHaveTextContent('Nothing is created until you press “Create”.');
  });

  it('cancels, and leaves the focus on the text rather than on "Suggest again"', async () => {
    server.use(...aiRequestHandlers('queued'));
    renderThread();
    await open();
    await user.click(await screen.findByRole('button', { name: 'Cancel the request' }));
    expect(await screen.findByText('The request was cancelled')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Suggest again' })).toBeInTheDocument();
    expect(status()).toHaveFocus();
  });

  it('says that it cannot cancel without a connection', async () => {
    server.use(...aiRequestHandlers('queued'));
    renderThread();
    await open();
    const cancel = await screen.findByRole('button', { name: 'Cancel the request' });
    setOnline(false);
    server.use(http.post('/api/ai/requests/:id/cancel', () => HttpResponse.error()));
    await user.click(cancel);
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t cancel.');
  });

  it.each([
    [
      'a hidden answer',
      null,
      'The answer is hidden: the discussion was deleted or you no longer have access to it.',
    ],
    ['an empty answer', [], 'No tasks found in this discussion.'],
  ])('says so for %s, without a form', async (_name, drafts, text) => {
    useApi(drafts);
    renderThread();
    await open();
    expect(await screen.findByText(text, { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
  });

  it('shows why a request failed', async () => {
    server.use(
      http.post('/api/ai/requests', () =>
        HttpResponse.json({ ...aiRequestMock('error'), kind: 'TASKS' }, { status: 201 }),
      ),
    );
    renderThread();
    await open();
    expect(await screen.findByText(/too busy and did not get to this request/)).toBeInTheDocument();
  });

  it('says that the discussion was deleted (UL-935)', async () => {
    const error = { code: 'ai.source_gone', message: 'The discussion was deleted' };
    server.use(
      http.post('/api/ai/requests', () =>
        HttpResponse.json({ ...aiRequestMock('error'), kind: 'TASKS', error }, { status: 201 }),
      ),
    );
    renderThread();
    await open();
    expect(await screen.findByText('The discussion was deleted.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Suggest again' })).not.toBeInTheDocument();
  });

  it('moves the focus to the text when "Suggest again" goes from under it (UL-935)', async () => {
    useApi([]);
    const { queryClient } = renderThread();
    await open();
    const again = await screen.findByRole('button', { name: 'Suggest again' });
    again.focus();

    const error = { code: 'ai.source_gone' as const, message: 'The discussion was deleted' };
    const id = `${REQUEST.slice(0, -1)}1`;
    act(() => {
      queryClient.setQueryData(getAiRequestGetQueryKey(id), {
        ...aiRequestMock('error'),
        id,
        kind: 'TASKS',
        error,
      });
    });

    await waitFor(() => {
      expect(status()).toHaveFocus();
    });
    expect(again).not.toBeInTheDocument();
  });

  it('says when a limit lets the next request through, and repeats it under the same id', async () => {
    const ids: unknown[] = [];
    const limits = [
      { ...aiQuotaExhaustedMock() },
      { ...aiQuotaExhaustedMock(), code: 'request.rate_limited', retryAfterMs: 40_000 },
    ];
    server.use(
      http.post('/api/ai/requests', async ({ request }) => {
        ids.push(((await request.json()) as { clientRequestId: string }).clientRequestId);
        return HttpResponse.json(limits[ids.length - 1], { status: 429 });
      }),
    );
    renderThread();
    await open();
    expect(await screen.findByText('The AI limit for today is reached.')).toBeInTheDocument();
    // Fourteen hours: the day is named too.
    expect(screen.getByText(/^You can try again after .*\d{4}, /)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Suggest again' }));
    expect(await screen.findByText(/You are going too fast/)).toBeInTheDocument();
    expect(screen.getByText(/^You can try again after \d+:\d+/)).toBeInTheDocument();
    expect(ids[1]).toBe(ids[0]);
  });

  it('fails at once offline instead of waiting for the network', async () => {
    setOnline(false);
    server.use(http.post('/api/ai/requests', () => HttpResponse.error()));
    renderThread();
    await open();
    expect(await screen.findByText(/Couldn’t send the request/)).toBeInTheDocument();
  });
});

describe('the form', () => {
  it('creates nothing when the window is opened, edited and closed', async () => {
    const api = useApi(FIVE);
    renderThread();
    await openForm();
    await user.type(titleOf(1), ' more{Enter}');
    await user.click(within(row(2)).getByRole('checkbox'));
    await user.type(titleOf(2), '{Enter}');
    await close();
    expect(screen.getByRole('complementary')).toHaveFocus();
    expect(api.created).toEqual([]);
    expect(toast).not.toHaveBeenCalled();
  });

  it('shows a planted link, picture and person as plain text, and creates nothing by itself', async () => {
    const planted = '[x](https://evil.example) ![y](https://evil.example/y.png) <img src=z>';
    const api = useApi([{ ...draft(planted, GONE), description: planted }]);
    renderThread();
    await openForm();

    const dialog = screen.getByRole('dialog');
    expect(titleOf(1)).toHaveValue(planted);
    expect(within(row(1)).getByLabelText('Description')).toHaveValue(planted);
    expect(dialog.querySelector('a, img, [href], [src], [srcset]')).toBeNull();
    expect(api.created).toEqual([]);
    expect(api.patched).toEqual([]);
  });

  it('creates the ticked tasks with the edits, linked to the root of the thread', async () => {
    const api = useApi([draft('One', ANN.id), draft('Two'), draft('Three')]);
    renderThread();
    await openForm();
    await user.clear(titleOf(1));
    await user.type(titleOf(1), 'Edited');
    await user.click(within(row(2)).getByRole('checkbox'));
    await user.click(within(row(3)).getByRole('button', { name: 'Assignee' }));
    await user.click(await screen.findByRole('option', { name: 'Ann' }));
    await user.click(createButton());

    expect(await screen.findByText('2 tasks created.')).toBeInTheDocument();
    expect(api.created).toEqual([
      { title: 'Edited', description: 'About One', sourceMessageId: ROOT },
      { title: 'Three', description: 'About Three', sourceMessageId: ROOT },
    ]);
    expect(api.patched).toEqual([
      { key: 'WEB-1', body: { version: 1, assigneeId: ANN.id } },
      { key: 'WEB-2', body: { version: 1, assigneeId: ANN.id } },
    ]);
    expect(onCreated.mock.calls).toEqual([
      [{ key: 'WEB-1', projectKey: 'WEB', title: 'Edited', status: 'TODO' }],
      [{ key: 'WEB-2', projectKey: 'WEB', title: 'Three', status: 'TODO' }],
    ]);
    expect(within(row(1)).getByRole('link', { name: 'WEB-1' })).toHaveAttribute(
      'href',
      '/workspaces/team/projects/WEB/tasks/WEB-1',
    );
    expect(titleOf(1)).toHaveAttribute('readonly');
    expect(status()).toHaveFocus();
    expect(createButton()).toBeDisabled();
  });

  it('keeps ten drafts, the most an answer holds', async () => {
    const api = useApi(Array.from({ length: 10 }, (_, index) => draft(`Draft ${String(index)}`)));
    renderThread();
    await openForm();
    await user.click(createButton());
    expect(
      await screen.findByText('10 tasks created.', undefined, { timeout: 12_000 }),
    ).toBeInTheDocument();
    expect(api.created).toHaveLength(10);
  }, 15_000);

  it('sends only the failed task with the next press', async () => {
    const api = useApi(FIVE, ({ title }, attempt) =>
      title === 'Three' && attempt === 1 ? refusal(403, 'task.write_forbidden') : undefined,
    );
    renderThread();
    await openForm();
    await user.click(createButton());
    expect(
      await screen.findByText('4 tasks created. Not created: 1.', undefined, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(within(row(3)).getByRole('status')).toHaveTextContent('Not created.');
    expect(within(row(3)).getByRole('checkbox')).toBeChecked();
    expect(screen.getAllByRole('link')).toHaveLength(4);

    await user.click(createButton());
    expect(
      await screen.findByText('5 tasks created.', undefined, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(api.titles()).toEqual(['One', 'Two', 'Three', 'Four', 'Five', 'Three']);
  }, 15_000);

  it.each([
    ['no answer', () => HttpResponse.error()],
    // The code is on every unhandled error: the task may have been saved before it.
    ['a failure of the api', () => refusal(500, 'server.internal')],
    ['a proxy that lost the answer', () => new HttpResponse('Bad gateway', { status: 502 })],
  ])('never repeats a task by itself after %s', async (_name, lost) => {
    const api = useApi([draft('One'), draft('Two')], ({ title }, attempt) =>
      title === 'One' && attempt === 1 ? lost() : undefined,
    );
    renderThread();
    await openForm();
    await user.click(createButton());
    // The connection is gone: the second one was not even tried.
    expect(
      await screen.findByText('No tasks confirmed yet. No answer: 1. Not sent yet: 1.'),
    ).toBeInTheDocument();
    expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');
    expect(within(row(1)).getByRole('link', { name: 'Open the tasks' })).toBeInTheDocument();
    expect(api.titles()).toEqual(['One']);

    await user.click(createButton());
    expect(await screen.findByText('1 task created. No answer: 1.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['One', 'Two']);
    expect(createButton()).toBeDisabled();

    letSettle();
    await user.click(within(row(1)).getByRole('button', { name: 'Send again' }));
    expect(await screen.findByText('2 tasks created.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['One', 'Two', 'One']);
    expect(status()).toHaveFocus();
  });

  it('sends once for a double tap on "Send again", even with an instant answer', async () => {
    const api = useApi([draft('One')], () => new HttpResponse('Bad gateway', { status: 502 }));
    renderThread();
    await openForm();
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    await user.click(createButton());
    const again = () => within(row(1)).getByRole('button', { name: 'Send again' });
    const ended = () => screen.findByText('No tasks confirmed yet. No answer: 1.');
    await ended();
    expect(api.created).toHaveLength(1);

    now += SETTLED_PRESS_GUARD_MS;
    await user.click(again());
    await waitFor(() => {
      expect(api.created).toHaveLength(2);
    });
    await ended();
    // The second tap: the button is back, and the finger is still over it.
    now += 150;
    await user.click(again());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText('Creating tasks: 1 of 1')).not.toBeInTheDocument();
    expect(api.created).toHaveLength(2);

    // The keyboard does not wait.
    again().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(api.created).toHaveLength(3);
    });
    await ended();
    now += SETTLED_PRESS_GUARD_MS;
    await user.click(again());
    await waitFor(() => {
      expect(api.created).toHaveLength(4);
    });
    await ended();
  });

  describe('a task whose answer was lost', () => {
    const again = () => within(row(1)).getByRole('button', { name: 'Send again' });
    const useLostTask = (second: () => Response) =>
      useApi([draft('One')], (_body, attempt) =>
        attempt === 1 ? HttpResponse.error() : attempt === 2 ? second() : undefined,
      );
    const loseTheAnswer = async () => {
      renderThread();
      await openForm();
      await user.click(createButton());
      await screen.findByText('No tasks confirmed yet. No answer: 1.');
      letSettle();
    };

    it('stays unclear when "Send again" is refused, until a send creates it', async () => {
      const api = useLostTask(() => refusal(429, 'request.rate_limited'));
      await loseTheAnswer();
      await user.click(again());
      await waitFor(() => {
        expect(within(row(1)).getByRole('status')).toHaveTextContent(
          'The repeat didn’t go through',
        );
      });
      expect(status()).toHaveTextContent('No tasks confirmed yet. No answer: 1.');
      expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');
      expect(createButton()).toBeDisabled();

      await close();
      await reopenForm();
      expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');
      expect(createButton()).toBeDisabled();

      letSettle();
      await user.click(again());
      expect(await screen.findByText('1 task created.')).toBeInTheDocument();
      expect(api.created).toHaveLength(3);
    });

    it('stays unclear when "Send again" had no connection', async () => {
      const api = useLostTask(() => HttpResponse.error());
      await loseTheAnswer();
      setOnline(false);
      await user.click(again());
      await waitFor(() => {
        expect(within(row(1)).getByRole('status')).toHaveTextContent('nothing was sent');
      });
      setOnline(true);
      expect(status()).toHaveTextContent('No tasks confirmed yet. No answer: 1.');
      expect(createButton()).toBeDisabled();
      expect(api.created).toHaveLength(1);
    });

    it.each([
      [
        'after a failure of the api',
        () => refusal(503, 'service.unavailable'),
        /No answer to the repeat either\. \S/,
      ],
      ['after a lost connection', () => HttpResponse.error(), /No answer to the repeat either\.$/],
    ])('says that the repeat got no answer either %s', async (_name, second, text) => {
      useLostTask(second);
      await loseTheAnswer();
      await user.click(again());
      await waitFor(() => {
        expect(within(row(1)).getByRole('status')).toHaveTextContent(text);
      });
      expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');

      await close();
      await reopenForm();
      expect(within(row(1)).getByRole('status')).toHaveTextContent(text);
    });

    it('waits for the project members before it is sent again', async () => {
      const api = useApi([draft('One', ANN.id)], (_body, attempt) =>
        attempt === 1 ? HttpResponse.error() : undefined,
      );
      const { queryClient } = renderThread();
      await openForm();
      await user.click(createButton());
      await screen.findByText('No tasks confirmed yet. No answer: 1.');
      await close();
      queryClient.removeQueries({ queryKey: getTaskListAssigneesQueryKey(SLUG, 'WEB') });
      const held = holdAnswer(() => HttpResponse.json([ANN]));
      server.use(http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, held.handler));
      await reopenForm();
      await held.asked;
      letSettle();
      expect(again()).toBeDisabled();
      expect(status()).toHaveTextContent('once the project members are loaded');
      held.answer();
      await waitFor(() => {
        expect(again()).toBeEnabled();
      });
      expect(status()).not.toHaveTextContent('project members');
      await user.click(again());
      expect(await screen.findByText('1 task created.')).toBeInTheDocument();
      expect(api.patched).toEqual([{ key: 'WEB-2', body: { version: 1, assigneeId: ANN.id } }]);
    });

    it('stays above the new suggestions, with its text and warning', async () => {
      const api = useApi([draft('One'), draft('Two')], ({ title }, attempt) =>
        title === 'One edited' && attempt === 1 ? HttpResponse.error() : undefined,
      );
      renderThread();
      await openForm();
      await user.type(titleOf(1), ' edited');
      expect(screen.queryByText(/need checking stay/)).not.toBeInTheDocument();
      await user.click(createButton());
      await screen.findByText('No tasks confirmed yet. No answer: 1. Not sent yet: 1.');
      expect(screen.getByText(/Tasks that need checking stay/)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Suggest again' }));
      await screen.findByRole('group', { name: 'Task 3' });
      expect(api.requests).toHaveLength(2);
      expect(titleOf(1)).toHaveValue('One edited');
      expect(titleOf(2)).toHaveValue('One');
      expect(titleOf(3)).toHaveValue('Two');
      expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');
      // One of the new ones may be the same task: the person decides.
      expect(screen.getByText(/The new tasks are not ticked/)).toBeInTheDocument();
      expect(within(row(2)).getByRole('checkbox')).not.toBeChecked();
      expect(within(row(3)).getByRole('checkbox')).not.toBeChecked();
      expect(createButton()).toBeDisabled();

      letSettle();
      await user.click(again());
      expect(await screen.findByText('1 task created.')).toBeInTheDocument();
      expect(api.titles()).toEqual(['One edited', 'One edited']);
      expect(screen.getByText(/The new tasks are not ticked/)).toBeInTheDocument();

      // Nobody has said no to them: they are there the next time.
      await close();
      await reopenForm();
      expect(titleOf(3)).toHaveValue('Two');
      expect(api.requests).toHaveLength(2);
      await user.click(within(row(3)).getByRole('checkbox'));
      await user.click(createButton());
      expect(await screen.findByText('2 tasks created.')).toBeInTheDocument();
      expect(api.titles()).toEqual(['One edited', 'One edited', 'Two']);
    });

    it('is not called "not created" by the toast when its repeat is refused after closing', async () => {
      useLostTask(() => refusal(429, 'request.rate_limited'));
      await loseTheAnswer();
      const held = holdAnswer(() => refusal(429, 'request.rate_limited'));
      server.use(http.post(TASKS, held.handler, { once: true }));
      await user.click(again());
      await held.asked;
      await close();
      held.answer();
      await waitFor(() => {
        expect(toast).toHaveBeenCalledTimes(1);
      });
      expect(toast).toHaveBeenCalledWith({
        palette: 'warning',
        title: 'Not clear whether the task was created',
        description:
          'No answer about one task: it may have been created. Check the project’s tasks.',
      });
    });

    it('is kept for the next opening even when it is unticked', async () => {
      const api = useApi([draft('One'), draft('Two')], ({ title }) =>
        title === 'One' ? HttpResponse.error() : undefined,
      );
      renderThread();
      await openForm();
      await user.click(createButton());
      await screen.findByText('No tasks confirmed yet. No answer: 1. Not sent yet: 1.');
      await user.click(createButton());
      await screen.findByText('1 task created. No answer: 1.');
      await user.click(within(row(1)).getByRole('checkbox'));
      await close();
      await reopenForm();
      expect(within(row(1)).getByRole('status')).toHaveTextContent('may have been created');
      expect(api.requests).toHaveLength(1);
    });
  });

  it('is unclear when the connection goes during the request', async () => {
    useApi([draft('One')], () => {
      setOnline(false);
      return HttpResponse.error();
    });
    renderThread();
    await openForm();
    await user.click(createButton());
    expect(await screen.findByText('No tasks confirmed yet. No answer: 1.')).toBeInTheDocument();
    expect(createButton()).toBeDisabled();
  });

  // Every order counts what the server has saved and compares it with what the rows say.
  it.each(Array.from({ length: 12 }, (_, index) => index + 1))(
    'never says "not created" about a saved task, in the random order %i',
    async (seed) => {
      let state = seed * 7919;
      const pick = <T,>(items: readonly T[]): T => {
        state = (state * 48271) % 2147483647;
        return items[state % items.length] as T;
      };
      const TITLES = ['One', 'Two', 'Three'] as const;
      const saved = { One: 0, Two: 0, Three: 0 };
      const sent = { One: 0, Two: 0, Three: 0 };
      const steps: string[] = [];
      useApi(
        TITLES.map((title) => draft(title, title === 'Two' ? ANN.id : null)),
        (body) => {
          const title = body.title as (typeof TITLES)[number];
          sent[title] += 1;
          const outcome = pick(['ok', '4xx', '5xx', 'lost'] as const);
          steps.push(`${title}: ${outcome}`);
          // The connection may go with any answer.
          if (pick([true, false])) setOnline(false);
          if (outcome === '4xx') return refusal(429, 'request.rate_limited');
          if (outcome === 'ok' || pick([true, false])) saved[title] += 1;
          if (outcome === '5xx') return refusal(500, 'server.internal');
          return outcome === 'lost' ? HttpResponse.error() : undefined;
        },
      );
      let patches = 0;
      server.use(
        http.patch(`${TASKS}/:key`, () => {
          patches += 1;
          return pick([
            () => HttpResponse.json({}),
            () => refusal(409, 'task.version_conflict'),
            () => refusal(500, 'server.internal'),
            () => HttpResponse.error(),
          ])();
        }),
      );
      const textOf = (index: number) => within(row(index + 1)).getByRole('status').textContent;
      const total = () => Object.values(sent).reduce((sum, count) => sum + count, 0);
      /** The press has sent something, and its run has ended. */
      const settled = (before: number) =>
        waitFor(() => {
          expect(total()).toBeGreaterThan(before);
          expect(status()).not.toHaveTextContent('Creating tasks');
        });
      const isDisabled = (button: HTMLElement) => button.hasAttribute('disabled');
      renderThread();
      await openForm();

      for (let step = 0; step < 8; step += 1) {
        const texts = TITLES.map((_, index) => textOf(index));
        if (texts.every((text) => text.startsWith('Created'))) break;
        const before = { ...sent };
        const repeats = screen.queryAllByRole('button', { name: 'Send again' });
        const isRepeat = repeats.length > 0 && (isDisabled(createButton()) || pick([true, false]));
        const button = isRepeat ? pick(repeats) : createButton();
        const isOffline = pick([true, false, false, false]);
        steps.push(`${isRepeat ? 'send again' : 'create'}${isOffline ? ' offline' : ''}`);
        setOnline(!isOffline);
        // `fireEvent` has no `detail`, as the keyboard: the guard of a double tap lets it through.
        const sentBefore = total();
        fireEvent.click(button);
        if (isOffline) {
          await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
          expect(total(), steps.join(', ')).toBe(sentBefore);
        } else {
          await settled(sentBefore);
        }
        setOnline(true);

        if (!isRepeat) {
          TITLES.forEach((title, index) => {
            const mayBeSent = texts[index] === '' || texts[index]?.startsWith('Not created');
            if (!mayBeSent) expect(sent[title], steps.join(', ')).toBe(before[title]);
          });
        }
        if (pick([true, false]) && !TITLES.every((_, i) => textOf(i).startsWith('Created'))) {
          steps.push('close and reopen');
          await close();
          await reopenForm();
        }
        TITLES.forEach((title, index) => {
          const text = textOf(index);
          const trail = `${title} says "${text}" after ${steps.join(', ')}`;
          if (text === '' || text.startsWith('Not created')) expect(saved[title], trail).toBe(0);
          else if (text.startsWith('Created')) expect(saved[title], trail).toBeGreaterThan(0);
          else expect(text, trail).toContain('may have been created');
        });
      }
      expect(patches).toBeLessThanOrEqual(1);
    },
  );

  it('knows that nothing was sent when there was no connection', async () => {
    const api = useApi([draft('One'), draft('Two')]);
    renderThread();
    await openForm();
    setOnline(false);
    await user.click(createButton());
    expect(
      await screen.findByText('No tasks created. Not created: 1. Not sent yet: 1.'),
    ).toBeInTheDocument();
    expect(within(row(1)).getByRole('status')).toHaveTextContent('nothing was sent');
    expect(api.created).toEqual([]);

    setOnline(true);
    await user.click(createButton());
    expect(await screen.findByText('2 tasks created.')).toBeInTheDocument();
  });

  it('says all the time who will see the tasks of a private channel', async () => {
    useApi([draft('One')]);
    const { set } = renderThread();
    await openForm();
    expect(screen.queryByText(/will see these tasks/)).not.toBeInTheDocument();
    set({ shownTo: 'Website' });
    const note = screen.getByText('Everyone in “Website” will see these tasks.');
    // Not among the rows, which scroll.
    expect(screen.getByRole('region', { name: 'Suggested tasks' })).not.toContainElement(note);
    await user.click(createButton());
    expect(await screen.findByText('1 task created.')).toBeInTheDocument();
    expect(note).toBeInTheDocument();
  });

  it.each([
    ['refused', () => refusal(409, 'task.version_conflict'), 'The assignee wasn’t set.'],
    ['refused', () => refusal(403, 'task.write_forbidden'), 'The assignee wasn’t set.'],
    ['lost', () => HttpResponse.error(), 'The assignee isn’t confirmed.'],
    ['lost', () => refusal(500, 'server.internal'), 'The assignee isn’t confirmed.'],
  ])('keeps a task whose assignee was %s as created', async (_name, answer, text) => {
    const api = useApi([draft('One', ANN.id)]);
    server.use(http.patch(`${TASKS}/:key`, answer));
    renderThread();
    await openForm();
    await user.click(createButton());
    expect(await screen.findByText('1 task created.')).toBeInTheDocument();
    expect(within(row(1)).getByRole('status')).toHaveTextContent(text);
    expect(createButton()).toBeDisabled();
    expect(api.created).toHaveLength(1);
  });

  it.each([
    ['refused', () => refusal(403, 'task.write_forbidden'), 'The assignee wasn’t set.'],
    ['lost', () => HttpResponse.error(), 'The assignee isn’t confirmed.'],
  ])('keeps a task whose assignee was %s above new suggestions', async (_name, answer, text) => {
    const api = useApi([draft('One', ANN.id)]);
    server.use(http.patch(`${TASKS}/:key`, answer, { once: true }));
    renderThread();
    await openForm();
    await user.click(createButton());
    await screen.findByText('1 task created.');
    await user.click(screen.getByRole('button', { name: 'Suggest again' }));
    await screen.findByRole('group', { name: 'Task 2' });
    expect(within(row(1)).getByRole('status')).toHaveTextContent(text);
    expect(within(row(1)).getByRole('link', { name: 'WEB-1' })).toBeInTheDocument();
    // It exists for certain, so the new one is ticked as always.
    expect(within(row(2)).getByRole('checkbox')).toBeChecked();
    expect(screen.queryByText(/The new tasks are not ticked/)).not.toBeInTheDocument();

    // With its assignee set, a created task has nothing to check and goes.
    await user.click(createButton());
    await screen.findByText('2 tasks created.');
    await user.click(screen.getByRole('button', { name: 'Suggest again' }));
    await waitFor(() => {
      expect(titleOf(2)).not.toHaveAttribute('readonly');
    });
    expect(screen.queryByRole('group', { name: 'Task 3' })).not.toBeInTheDocument();
    expect(api.created).toHaveLength(2);
  });

  it('sends no more tasks after an assignee request without an answer', async () => {
    const api = useApi([draft('One', ANN.id), draft('Two')]);
    server.use(http.patch(`${TASKS}/:key`, () => HttpResponse.error(), { once: true }));
    renderThread();
    await openForm();
    await user.click(createButton());
    expect(await screen.findByText('1 task created. Not sent yet: 1.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['One']);

    await user.click(createButton());
    expect(await screen.findByText('2 tasks created.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['One', 'Two']);
  });

  it('checks only the ticked tasks and goes to the first wrong field', async () => {
    const api = useApi([draft('One'), draft('Two')]);
    renderThread();
    await openForm();
    await user.clear(titleOf(1));
    await user.click(createButton());
    await waitFor(() => {
      expect(titleOf(1)).toHaveFocus();
    });
    expect(within(row(1)).getByText('Enter a task title')).toBeInTheDocument();
    expect(api.created).toEqual([]);

    await user.click(within(row(1)).getByRole('checkbox'));
    expect(within(row(1)).queryByText('Enter a task title')).not.toBeInTheDocument();
    await user.click(createButton());
    expect(await screen.findByText('1 task created.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['Two']);
  });

  it('sends each task once for a double press', async () => {
    const api = useApi(FIVE);
    renderThread();
    await openForm();
    const button = createButton();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText('5 tasks created.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['One', 'Two', 'Three', 'Four', 'Five']);
  });

  it('keeps a task as created when the connection goes before its assignee is sent', async () => {
    const api = useApi([draft('One', ANN.id), draft('Two')], () => {
      setOnline(false);
      return undefined;
    });
    renderThread();
    await openForm();
    await user.click(createButton());
    expect(await screen.findByText('1 task created. Not sent yet: 1.')).toBeInTheDocument();
    expect(within(row(1)).getByRole('status')).toHaveTextContent('The assignee isn’t confirmed.');
    expect(api.patched).toEqual([]);
    expect(api.titles()).toEqual(['One']);
  });

  it('opens without the names when they cannot be loaded, and says what that means', async () => {
    const api = useApi([draft('One', ANN.id)]);
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects/WEB/assignees`, () => HttpResponse.error()),
    );
    renderThread();
    setOnline(false);
    await openForm();
    expect(within(row(1)).getByRole('status')).toHaveTextContent('created without an assignee');
    setOnline(true);
    await user.click(createButton());
    expect(await screen.findByText('1 task created.')).toBeInTheDocument();
    expect(api.patched).toEqual([]);
  });

  it('shows a drafted person who has left the project as nobody, and assigns nobody', async () => {
    const api = useApi([draft('One', GONE)]);
    renderThread();
    await openForm();
    expect(within(row(1)).getByRole('button', { name: 'Assignee' })).toHaveTextContent(
      'Unassigned',
    );
    expect(within(row(1)).getByRole('status')).toHaveTextContent('not a member of the project');
    await user.click(createButton());
    expect(await screen.findByText('1 task created.')).toBeInTheDocument();
    expect(api.patched).toEqual([]);
  });
});

describe('what outlives the window', () => {
  it('keeps a request accepted after the thread was closed, and sends no second one', async () => {
    const api = useApi([draft('One')]);
    const held = holdAnswer(() =>
      HttpResponse.json({ ...aiRequestMock('cancelled'), kind: 'TASKS' }, { status: 201 }),
    );
    server.use(http.post('/api/ai/requests', held.handler, { once: true }));
    const { queryClient, set } = renderThread();
    await open();
    await held.asked;
    const [create] = queryClient.getMutationCache().findAll({ status: 'pending' });
    set({ isMounted: false });
    held.answer();
    await waitFor(() => {
      expect(create?.state.status).toBe('success');
    });

    set({ isMounted: true });
    await open();
    expect(await screen.findByText('The request was cancelled')).toBeInTheDocument();
    expect(api.requests).toEqual([]);
  });

  it('shows the same request and the edits when the thread is opened again, and only there', async () => {
    const api = useApi(FIVE);
    const { set } = renderThread();
    await openForm();
    await user.type(titleOf(1), ' edited');
    set({ isMounted: false });
    set({ rootId: OTHER_ROOT });
    await openForm();
    expect(titleOf(1)).toHaveValue('One');
    expect(api.requests).toHaveLength(2);
    set({ rootId: ROOT });
    await openForm();
    expect(titleOf(1)).toHaveValue('One edited');
    expect(api.requests).toHaveLength(2);
  });

  it('starts anew after every task was created', async () => {
    const api = useApi([draft('One')]);
    renderThread();
    await openForm();
    await user.click(createButton());
    await screen.findByText('1 task created.');
    await close();
    await openForm();
    expect(api.requests).toHaveLength(2);
    expect(titleOf(1)).not.toHaveAttribute('readonly');
  });

  it('keeps an open window when the button goes away', async () => {
    useApi(FIVE);
    const { set } = renderThread();
    await openForm();
    await user.type(titleOf(1), ' edited');
    set({ isOffered: false });
    expect(titleOf(1)).toHaveValue('One edited');
  });

  it('keeps the edits when "Suggest again" is refused, and until new drafts come', async () => {
    useApi(FIVE);
    renderThread();
    await openForm();
    await user.type(titleOf(1), ' edited');

    server.use(
      http.post(
        '/api/ai/requests',
        () => HttpResponse.json(aiQuotaExhaustedMock(), { status: 429 }),
        {
          once: true,
        },
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Suggest again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The AI limit for today is reached.',
    );
    expect(titleOf(1)).toHaveValue('One edited');

    server.use(
      http.post(
        '/api/ai/requests',
        () => HttpResponse.json({ ...aiRequestMock('error'), kind: 'TASKS' }, { status: 201 }),
        { once: true },
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Suggest again' }));
    await user.click(await screen.findByRole('button', { name: 'Back to the previous list' }));
    expect(titleOf(1)).toHaveValue('One edited');
  });

  it('stops after the task under way when the window closes, and says what was created', async () => {
    const held = holdAnswer(() =>
      HttpResponse.json(
        { key: 'WEB-1', title: 'One', status: 'TODO', version: 1 },
        { status: 201 },
      ),
    );
    const api = useApi(FIVE);
    server.use(http.post(TASKS, held.handler, { once: true }));
    renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    expect(status()).toHaveTextContent('Creating tasks: 1 of 5');
    await close();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({
      title: '1 task created',
      description: expect.stringMatching(/^4 tasks were not created/) as string,
    });
    expect(api.created).toEqual([]);
    expect(onCreated).toHaveBeenCalledTimes(1);

    await openForm();
    expect(within(row(1)).getByRole('link', { name: 'WEB-1' })).toBeInTheDocument();
    await user.click(createButton());
    expect(await screen.findByText('5 tasks created.')).toBeInTheDocument();
    expect(api.titles()).toEqual(['Two', 'Three', 'Four', 'Five']);
  });

  it('does not call a task without an answer "not created" after the window has closed', async () => {
    const held = holdAnswer(() => HttpResponse.error());
    useApi([draft('One'), draft('Two'), draft('Three')]);
    server.use(http.post(TASKS, held.handler, { once: true }));
    renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    await close();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });
    expect(toast).toHaveBeenCalledWith({
      palette: 'warning',
      title: 'Not clear whether the task was created',
      description:
        'No answer about one task: it may have been created. Check the project’s tasks. ' +
        '2 tasks were not created. The drafts are kept until you reload the page.',
    });

    await openForm();
    expect(status()).toHaveTextContent('No tasks confirmed yet. No answer: 1. Not sent yet: 2.');
  });

  it('does not send the person to a button that has gone with the access', async () => {
    const held = holdAnswer(() => refusal(403, 'task.write_forbidden'));
    useApi([draft('One'), draft('Two')]);
    server.use(http.post(TASKS, held.handler, { once: true }));
    const { set } = renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    set({ isOffered: false });
    await close();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('button', { name: 'Suggest tasks' })).not.toBeInTheDocument();
    expect(toast).toHaveBeenCalledWith({
      palette: 'info',
      title: 'No tasks created',
      description: '2 tasks were not created. The drafts are kept until you reload the page.',
    });

    // The right is back, and so are the drafts.
    set({ isOffered: true });
    await openForm();
    expect(titleOf(2)).toHaveValue('Two');
  });

  it('counts what was created before the task without an answer', async () => {
    const held = holdAnswer(() => HttpResponse.error());
    useApi([draft('One'), draft('Two')]);
    renderThread();
    await openForm();
    onCreated.mockImplementationOnce(() => {
      server.use(http.post(TASKS, held.handler, { once: true }));
    });
    await user.click(createButton());
    await held.asked;
    await close();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });
    expect(toast).toHaveBeenCalledWith({
      palette: 'warning',
      title: '1 task created',
      description: 'No answer about one task: it may have been created. Check the project’s tasks.',
    });
  });

  it.each([
    ['refused', () => refusal(403, 'task.write_forbidden'), 'The assignee wasn’t set: WEB-1.'],
    ['lost', () => HttpResponse.error(), 'The assignee isn’t confirmed, check it: WEB-1.'],
  ])(
    'names the task whose assignee was %s after the window has closed',
    async (_n, answer, text) => {
      const held = holdAnswer(answer);
      useApi([draft('One', ANN.id)]);
      server.use(http.patch(`${TASKS}/:key`, held.handler));
      renderThread();
      await openForm();
      await user.click(createButton());
      await held.asked;
      await close();
      held.answer();
      await waitFor(() => {
        expect(toast).toHaveBeenCalledTimes(1);
      });
      expect(toast).toHaveBeenCalledWith({
        palette: 'warning',
        title: '1 task created',
        description: text,
      });
    },
  );
});

describe('while the closing window is still on the page', () => {
  /** The modal goes only after its animation; jsdom has none, so without this it goes at once. */
  const animateModal = () => {
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = real(element, pseudo);
      return new Proxy(style, {
        get: (target, name) => {
          if (name === 'animationName') return element.getAttribute('data-state') ?? 'none';
          const value: unknown = Reflect.get(target, name, target);
          return typeof value === 'function' ? (value.bind(target) as unknown) : value;
        },
      });
    });
  };
  const taskOne = () =>
    HttpResponse.json({ key: 'WEB-1', title: 'One', status: 'TODO', version: 1 }, { status: 201 });
  const startClosing = async () => {
    await user.keyboard('{Escape}');
    expect(document.querySelector('[data-slot="modal"]')).toHaveAttribute('data-state', 'closed');
  };
  const create = () => screen.getByRole('button', { name: 'Create', hidden: true });

  it('stops the queue at once and says so in a toast', async () => {
    animateModal();
    const held = holdAnswer(taskOne);
    const api = useApi(FIVE);
    server.use(http.post(TASKS, held.handler, { once: true }));
    renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    await startClosing();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ title: '1 task created' });
    expect(api.created).toEqual([]);

    // Nor does a press on the window that is going.
    fireEvent.click(create());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(api.created).toEqual([]);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('a new opening does not revive the old queue', async () => {
    animateModal();
    const held = holdAnswer(taskOne);
    const api = useApi(FIVE);
    server.use(http.post(TASKS, held.handler, { once: true }));
    renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    await startClosing();
    fireEvent.click(screen.getByRole('button', { name: 'Suggest tasks', hidden: true }));
    held.answer();
    expect(await screen.findByText('1 task created. Not sent yet: 4.')).toBeInTheDocument();
    expect(api.created).toEqual([]);
    expect(toast).not.toHaveBeenCalled();

    await user.click(createButton());
    expect(await screen.findByText('5 tasks created.')).toBeInTheDocument();
  });

  it('keeps a finished list until it has gone', async () => {
    animateModal();
    const held = holdAnswer(taskOne);
    const api = useApi([draft('One')]);
    server.use(http.post(TASKS, held.handler, { once: true }));
    const { set } = renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    await startClosing();
    held.answer();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('1 task created.')).toBeInTheDocument();

    set({ isMounted: false });
    set({ isMounted: true });
    await openForm();
    expect(api.requests).toHaveLength(2);
  });
});

describe('after the session ended in another tab', () => {
  const taskCreated = () =>
    HttpResponse.json({ key: 'WEB-1', title: 'One', status: 'TODO', version: 1 }, { status: 201 });
  it.each([
    { nextUserSignsIn: false, answer: taskCreated, state: 'success' },
    { nextUserSignsIn: true, answer: taskCreated, state: 'success' },
    { nextUserSignsIn: true, answer: () => refusal(403, 'task.write_forbidden'), state: 'error' },
  ])('sends and keeps nothing more: %o', async ({ nextUserSignsIn, answer, state }) => {
    const held = holdAnswer(answer);
    const api = useApi([draft('One', ANN.id), draft('Two')]);
    server.use(http.post(TASKS, held.handler, { once: true }));
    const { queryClient, set } = renderThread();
    await openForm();
    await user.click(createButton());
    await held.asked;
    const [run] = queryClient.getMutationCache().findAll({ status: 'pending' });
    await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn }));
    set({ isMounted: false });
    held.answer();
    await waitFor(() => {
      expect(run?.state.status).toBe(state);
    });
    // The callbacks of the run come after the state.
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.created).toEqual([]);
    expect(api.patched).toEqual([]);
    expect(onCreated).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();

    // The next account is asked about its own thread, not shown this one's drafts.
    set({ isMounted: true });
    await openForm();
    expect(api.requests).toHaveLength(2);
    expect(within(row(1)).getByRole('status')).toBeEmptyDOMElement();
  });

  it('does not give the next account a request accepted too late', async () => {
    const accepted = (state: 'error' | 'cancelled') => () =>
      HttpResponse.json({ ...aiRequestMock(state), kind: 'TASKS' }, { status: 201 });
    const first = holdAnswer(accepted('error'));
    const second = holdAnswer(accepted('cancelled'));
    server.use(http.post('/api/ai/requests', first.handler, { once: true }));
    const { queryClient, set } = renderThread();
    await open();
    await first.asked;
    const [create] = queryClient.getMutationCache().findAll({ status: 'pending' });
    await act(() => leaveFromAnotherTab({ queryClient, nextUserSignsIn: true }));
    set({ isMounted: false });
    server.use(http.post('/api/ai/requests', second.handler));
    set({ isMounted: true });
    await open();
    await second.asked;

    first.answer();
    await waitFor(() => {
      expect(create?.state.status).toBe('success');
    });
    expect(status()).toHaveTextContent('Sending the request');
    second.answer();
    expect(await screen.findByText('The request was cancelled')).toBeInTheDocument();
  });
});

// The entries of AI follow the workspace (UL-1029).
describe('SuggestTasks refused because the assistant is switched off', () => {
  function Offered() {
    return <p>{useAiOffered(SLUG) ? 'AI offered' : 'AI not offered'}</p>;
  }

  it.each([
    ['a refused request', () => http.post('/api/ai/requests', () => refusal(503, 'ai.disabled'))],
    [
      'a request that ended so',
      () =>
        http.post('/api/ai/requests', () =>
          HttpResponse.json(
            {
              ...aiRequestMock('error'),
              kind: 'TASKS',
              id: REQUEST,
              error: { code: 'ai.disabled', message: 'off' },
            },
            { status: 201 },
          ),
        ),
    ],
  ])('reads the workspace again after %s', async (_name, post) => {
    let reads = 0;
    server.use(
      http.get(`/api/workspaces/${SLUG}`, () => {
        reads += 1;
        return HttpResponse.json({ name: 'Team', aiEnabled: reads === 1 });
      }),
      post(),
      http.get('/api/ai/requests/:id', () =>
        HttpResponse.json({
          ...aiRequestMock('error'),
          kind: 'TASKS',
          id: REQUEST,
          error: { code: 'ai.disabled', message: 'off' },
        }),
      ),
    );
    renderWithApi(
      <>
        <Offered />
        <Thread />
      </>,
    );
    await screen.findByText('AI offered');
    await open();

    expect(await screen.findByText('AI not offered')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  it('reads the workspace when the refusal comes after the window has closed', async () => {
    let reads = 0;
    const held = holdAnswer(() => refusal(503, 'ai.disabled'));
    server.use(
      http.get(`/api/workspaces/${SLUG}`, () => {
        reads += 1;
        return HttpResponse.json({ name: 'Team', aiEnabled: reads === 1 });
      }),
      http.post('/api/ai/requests', held.handler),
    );
    renderWithApi(
      <>
        <Offered />
        <Thread />
      </>,
    );
    await screen.findByText('AI offered');
    await open();
    await held.asked;
    await close();

    held.answer();
    expect(await screen.findByText('AI not offered')).toBeInTheDocument();
    expect(reads).toBe(2);
  });
});
