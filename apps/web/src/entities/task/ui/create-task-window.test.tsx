import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getBoardGetQueryKey, getTaskListQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { uuidv7 } from '@/shared/lib';
import {
  holdAnswer,
  holdExitAnimation,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { toast } from '@/shared/ui/toast';
import { Conceal } from '@/shared/ui';
import { CreateTaskWindow } from './create-task-window';

vi.mock('@/shared/ui/toast', () => ({ toast: vi.fn() }));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

// jsdom does not implement scrollIntoView; the window calls it to show a refusal.
Element.prototype.scrollIntoView = vi.fn();

const SLUG = 'team';
const URL_OF_TASKS = `/api/workspaces/${SLUG}/projects/:key/tasks`;
const SOURCE = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';

interface Sent {
  project: string;
  title: string;
  description: string;
  clientRequestId: string;
}
type Answer = 'stored' | 'stored, answer lost' | 'not stored, answer lost' | 'forbidden';

const taskAnswer = (number: number, { project, title, description }: Sent) =>
  HttpResponse.json(
    {
      id: uuidv7(),
      key: `${project}-${String(number)}`,
      number,
      title,
      description,
      status: 'TODO',
      version: 1,
    },
    { status: 201 },
  );
const refusal = (status: number, body: object) => () =>
  HttpResponse.json({ statusCode: status, message: 'No', error: 'Error', ...body }, { status });
const keyUsed = (taskKey: string | null) =>
  refusal(409, { code: 'task.client_request_id_reused', taskKey });
const forbidden = refusal(403, { code: 'task.write_forbidden' });

/**
 * An api that keeps tasks by key, as the real one does. The answers are taken in turn, then
 * everything is stored.
 */
function useTasksApi(answers: Answer[] = []) {
  const sent: Sent[] = [];
  const stored = new Map<string, Sent>();
  const respond = (request: Sent): Response => {
    const answer = answers.shift() ?? 'stored';
    sent.push(request);
    if (answer === 'not stored, answer lost') return HttpResponse.error();
    const earlier = stored.get(request.clientRequestId);
    const number = [...stored.keys()].indexOf(request.clientRequestId) + 1;
    if (!earlier && answer === 'forbidden') return forbidden();
    if (earlier && JSON.stringify(earlier) !== JSON.stringify(request)) {
      return keyUsed(`${earlier.project}-${String(number)}`)();
    }
    stored.set(request.clientRequestId, request);
    if (answer === 'stored, answer lost') return HttpResponse.error();
    return taskAnswer(number || stored.size, request);
  };
  server.use(
    http.post(URL_OF_TASKS, async ({ request, params }) =>
      respond({
        project: String(params.key),
        ...((await request.json()) as Omit<Sent, 'project'>),
      }),
    ),
  );
  const titles = () => [...stored.values()].map(({ title }) => title);
  return { sent, titles, respond };
}

type WindowProps = Parameters<typeof CreateTaskWindow>[0];

const DRAFT = { title: 'Fix login', description: 'Steps', projectKey: 'WEB' };
const projectSelect: WindowProps['projectSelect'] = {
  isBlocked: false,
  notice: null,
  render: ({ value, onChange, isDisabled }) => (
    <select
      value={value}
      disabled={isDisabled}
      onChange={(event) => {
        onChange(event.target.value);
      }}
    >
      <option value="">None</option>
      <option value="WEB">WEB</option>
      <option value="OPS">OPS</option>
    </select>
  ),
};

/** `isUnmounted`: the window goes away when it closes, as on the channel page. */
function Page({ isUnmounted, ...props }: Partial<WindowProps> & { isUnmounted: boolean }) {
  const [isOpen, setIsOpen] = useState(true);
  return (
    <>
      <button
        onClick={() => {
          setIsOpen(true);
        }}
      >
        Open
      </button>
      {isUnmounted && !isOpen ? null : (
        <CreateTaskWindow
          workspaceSlug={SLUG}
          attemptId="window"
          title="New task"
          draft={DRAFT}
          keptHint="It is kept."
          projectSelect={projectSelect}
          {...props}
          isShown={isOpen}
          onClose={() => {
            setIsOpen(false);
          }}
        />
      )}
    </>
  );
}

function openWindow(props: Partial<WindowProps> & { isUnmounted?: boolean } = {}) {
  const user = userEvent.setup();
  const view = renderWithApi(<Page attemptId={uuidv7()} isUnmounted={false} {...props} />, {
    locale: 'en',
  });
  const title = () => screen.getByLabelText(/^Title/);
  return {
    user,
    title,
    queryClient: view.queryClient,
    leave: view.unmount,
    project: () => screen.getByLabelText('Project'),
    reopen: () => user.click(screen.getByRole('button', { name: 'Open' })),
    create: () => user.click(screen.getByRole('button', { name: 'Create task' })),
    cancel: () => user.click(screen.getByRole('button', { name: 'Cancel' })),
    retitle: async (text: string) => {
      await user.clear(title());
      await user.type(title(), text);
    },
    closed: () =>
      waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      }),
  };
}

/** The clock stands still: a slow machine must not run past the guard. */
function stopClock() {
  const now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  return {
    pass: () => {
      clock.mockReturnValue(now + 1_000);
    },
  };
}

const SAME = /the same task won’t be created twice/;
const EDITED = /If it is already created, this one won’t be/;
const UNCLEAR = 'The task may already be created';
const EARLIER = 'An earlier version is already created';
const FAILED = 'Couldn’t create the task';
const doubt = () => screen.findByText(SAME);
const isSeen = (text: RegExp) =>
  !screen.getByText(text).closest('[data-slot="alert"]')?.classList.contains('invisible');
const toasts = () => vi.mocked(toast).mock.calls.map(([options]) => options);

beforeEach(() => {
  vi.mocked(toast).mockClear();
  push.mockClear();
  vi.mocked(Element.prototype.scrollIntoView).mockClear();
  startTestSession();
});

describe('creating a task again after a lost answer (UL-1022)', () => {
  it.each(['stored, answer lost', 'not stored, answer lost'] as const)(
    'creates one task with the second press (%s)',
    async (first) => {
      const api = useTasksApi([first]);
      const page = openWindow();
      await page.create();
      expect(await doubt()).toBeVisible();
      expect(screen.queryByText(FAILED)).not.toBeInTheDocument();

      await page.create();
      await page.closed();
      expect(api.titles()).toEqual(['Fix login']);
      expect(api.sent[1]).toEqual(api.sent[0]);
      // The new row of the list is the sign of it.
      expect(toast).not.toHaveBeenCalled();
    },
  );

  it('warns about another text or project before it is sent, and takes the warning back', async () => {
    const api = useTasksApi(['stored, answer lost']);
    const page = openWindow();
    await page.create();
    await doubt();
    expect([isSeen(SAME), isSeen(EDITED)]).toEqual([true, false]);

    const description = screen.getByLabelText(/^Description/);
    for (const field of [page.title(), description]) {
      await page.user.type(field, '!');
      expect([isSeen(SAME), isSeen(EDITED)]).toEqual([false, true]);
      // A space at the end is not sent.
      await page.user.type(field, '{Backspace} ');
      expect([isSeen(SAME), isSeen(EDITED)]).toEqual([true, false]);
    }
    await page.user.selectOptions(page.project(), 'OPS');
    expect(isSeen(EDITED)).toBe(true);
    await page.user.selectOptions(page.project(), 'WEB');
    expect(isSeen(EDITED)).toBe(false);
    expect(api.sent).toHaveLength(1);
  });

  it('makes no second task in another project, and names the first', async () => {
    const api = useTasksApi(['stored, answer lost']);
    const page = openWindow();
    await page.create();
    await doubt();
    await page.user.selectOptions(page.project(), 'OPS');
    const clock = stopClock();
    await page.create();

    expect(await screen.findByText(EARLIER)).toBeVisible();
    expect(screen.getByText(/It is WEB-1\. This version was not created/)).toBeVisible();
    expect(screen.queryByText(EDITED)).not.toBeInTheDocument();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await page.user.click(screen.getByRole('button', { name: 'Open WEB-1 in a new tab' }));
    expect(open).toHaveBeenCalledWith(
      '/workspaces/team/projects/WEB/tasks/WEB-1',
      '_blank',
      'noopener',
    );
    open.mockRestore();

    // The second press of a double click, validated only after the pause.
    fireEvent.submit(page.title().closest('form')!);
    clock.pass();
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(api.sent).toHaveLength(2);
    await page.create();
    await page.closed();
    expect(api.sent.map(({ project }) => project)).toEqual(['WEB', 'OPS', 'OPS']);
    expect(api.titles()).toHaveLength(2);
  });

  it('says so when the earlier task cannot be opened', async () => {
    server.use(http.post(URL_OF_TASKS, keyUsed(null)));
    const page = openWindow();
    await page.create();
    expect(await screen.findByText(EARLIER)).toBeVisible();
    expect(screen.getByText(/You can’t open that task any more/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /new tab/ })).not.toBeInTheDocument();
  });

  it('creates the changed text when the earlier one was not stored', async () => {
    const api = useTasksApi(['not stored, answer lost']);
    const page = openWindow();
    await page.create();
    await doubt();
    await page.retitle('Fix logout');
    await page.create();
    await page.closed();
    expect(api.titles()).toEqual(['Fix logout']);
    // The first request comes at last: the key is taken.
    expect(api.respond(api.sent[0]!).status).toBe(409);
  });

  it('keeps the doubt through a refusal, which goes with its project', async () => {
    const api = useTasksApi(['not stored, answer lost', 'forbidden']);
    const page = openWindow();
    await page.create();
    await doubt();
    await page.create();
    expect(await screen.findAllByText(FAILED)).toHaveLength(2);
    expect(isSeen(SAME)).toBe(true);

    await page.user.selectOptions(page.project(), 'OPS');
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    expect(isSeen(EDITED)).toBe(true);
    await page.create();
    await page.closed();
    expect(new Set(api.sent.map(({ clientRequestId }) => clientRequestId)).size).toBe(1);
  });

  it('shows a refusal without a doubt, and starts anew after it was seen', async () => {
    const api = useTasksApi(['forbidden']);
    const page = openWindow();
    await page.retitle('Another title');
    await page.create();
    expect(await screen.findByText(FAILED)).toBeVisible();
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toEqual([
      screen.getByRole('button', { name: 'Create task' }).parentElement,
    ]);
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    await page.cancel();
    await page.reopen();
    expect(page.title()).toHaveValue('Fix login');
    expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
    await page.create();
    await page.closed();
    expect(api.sent[1]?.clientRequestId).not.toBe(api.sent[0]?.clientRequestId);
  });

  it.each([true, false])(
    'opens again with the text that may be stored, and its key (unmounted: %s)',
    async (isUnmounted) => {
      const api = useTasksApi(['stored, answer lost']);
      const page = openWindow({ isUnmounted });
      await page.retitle('Another title');
      await page.create();
      await doubt();
      await page.retitle('Typed since');
      await page.cancel();
      await page.closed();

      await page.reopen();
      expect(page.title()).toHaveValue('Another title');
      expect(isSeen(SAME)).toBe(true);
      await page.create();
      await page.closed();
      expect(api.titles()).toEqual(['Another title']);
      // Created: the next opening starts from the draft.
      await page.reopen();
      expect(page.title()).toHaveValue('Fix login');
    },
  );

  it.each([true, false])(
    'creates a separate task at once from a window opened again (unmounted: %s)',
    async (isUnmounted) => {
      const api = useTasksApi();
      const page = openWindow({ isUnmounted });
      // The clock stands still: however fast the person is.
      stopClock();
      for (const title of ['One', 'Two', 'Three']) {
        await page.retitle(title);
        await page.create();
        await page.closed();
        await page.reopen();
      }
      expect(api.titles()).toEqual(['One', 'Two', 'Three']);
    },
  );

  it('creates one task for two presses before the first is validated', async () => {
    const api = useTasksApi();
    const page = openWindow();
    const form = page.title().closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await page.closed();
    await waitFor(() => {
      expect(page.queryClient.isMutating()).toBe(0);
    });
    expect(api.sent).toHaveLength(1);
  });

  it('cannot be submitted while the window closes', async () => {
    holdExitAnimation();
    useTasksApi();
    const page = openWindow();
    const button = screen.getByRole('button', { name: 'Create task' });
    expect(button).toBeEnabled();
    await page.cancel();
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it('does not send for Enter held down, and leaves it to the description', () => {
    useTasksApi();
    const page = openWindow();
    const held = { key: 'Enter', repeat: true };
    // `false`: the default action, the submit, is prevented.
    expect(fireEvent.keyDown(page.title(), held)).toBe(false);
    expect(fireEvent.keyDown(page.title(), { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(screen.getByLabelText(/^Description/), held)).toBe(true);
  });

  it('announces a second lost answer too, though the text is the same', async () => {
    useTasksApi(['not stored, answer lost', 'not stored, answer lost']);
    const page = openWindow();
    await page.create();
    await doubt();
    const first = screen.getByRole('alert');
    await page.user.type(page.title(), '!');
    expect(screen.getByRole('alert')).toBe(first);
    await page.create();
    await waitFor(() => {
      expect(first).not.toBeInTheDocument();
    });
    expect(screen.getByRole('alert')).toHaveTextContent(EDITED);
    // A message that has to scroll is within reach of the keyboard.
    expect(screen.getByRole('group', { name: UNCLEAR })).toHaveAttribute('tabindex', '0');
  });

  it('brings a missing project into sight', async () => {
    const api = useTasksApi();
    const page = openWindow({ draft: { ...DRAFT, projectKey: '' } });
    const fields = page.title().closest('form')!.firstElementChild!;
    fields.scrollTop = 50;
    await page.create();
    expect(await screen.findByText('Select a project for the task')).toBeInTheDocument();
    expect(fields.scrollTop).toBe(0);
    expect(api.sent).toEqual([]);
  });

  it('sends at once when the browser is taken for offline, and never later by itself', async () => {
    onlineManager.setOnline(false);
    onTestFinished(() => {
      onlineManager.setOnline(true);
    });
    const api = useTasksApi();
    const page = openWindow();
    await page.create();
    await page.closed();
    expect(api.titles()).toEqual(['Fix login']);
  });

  it.each([
    ['a success', 'stored'],
    ['a lost answer', 'stored, answer lost'],
  ] as const)(
    'reads the list and the board of the project again after %s',
    async (_name, answer) => {
      useTasksApi([answer]);
      const page = openWindow();
      const keys = [getTaskListQueryKey(SLUG, 'WEB'), getBoardGetQueryKey(SLUG, 'WEB')];
      const other = getTaskListQueryKey(SLUG, 'OPS');
      for (const key of [...keys, other]) page.queryClient.setQueryData(key, []);
      await page.create();
      await waitFor(() => {
        for (const key of keys) {
          expect(page.queryClient.getQueryState(key)?.isInvalidated).toBe(true);
        }
      });
      expect(page.queryClient.getQueryState(other)?.isInvalidated).toBe(false);
    },
  );
});

describe('a window closed before the answer', () => {
  async function closeWhileCreating(
    respond: () => Response,
    props: Parameters<typeof openWindow>[0] = {},
  ) {
    const held = holdAnswer(respond);
    server.use(http.post(URL_OF_TASKS, held.handler));
    const page = openWindow(props);
    await page.retitle('Another title');
    await page.create();
    await held.asked;
    expect(page.title()).toHaveAttribute('readonly');
    expect(page.project()).toBeDisabled();
    // The button keeps its caption, and so its width: nothing beside it moves.
    expect(screen.getByRole('button', { name: 'Create task' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create task' }).querySelector('svg')).toBeNull();
    expect(screen.getByRole('status')).toContainElement(screen.getByLabelText('Creating the task'));
    await page.cancel();
    await page.closed();
    return { page, answer: held.answer };
  }
  const created = () =>
    taskAnswer(4, { project: 'WEB', title: 'Another title', description: '', clientRequestId: '' });

  it.each([
    ['lost', () => HttpResponse.error(), UNCLEAR, undefined],
    ['refused', forbidden, FAILED, undefined],
    ['an earlier version', keyUsed('WEB-3'), EARLIER, '/workspaces/team/projects/WEB/tasks/WEB-3'],
    ['an earlier version out of reach', keyUsed(null), EARLIER, undefined],
  ])('tells of an answer that is %s and keeps the text', async (_name, respond, told, link) => {
    const { page, answer } = await closeWhileCreating(respond);
    answer();
    await waitFor(() => {
      expect(toasts().map(({ title }) => title)).toEqual([told]);
    });
    expect(toasts()[0]?.description).toMatch(/ It is kept\.$/);
    toasts()[0]?.action?.onClick();
    expect(push.mock.calls).toEqual(link === undefined ? [] : [[link]]);
    await page.reopen();
    expect(page.title()).toHaveValue('Another title');
    expect(screen.getAllByText(told)[0]).toBeInTheDocument();
  });

  it('offers the created task', async () => {
    const onCreated = vi.fn();
    const { answer } = await closeWhileCreating(created, { onCreated });
    answer();
    await waitFor(() => {
      expect(toasts().map(({ title }) => title)).toEqual(['Task WEB-4 created']);
    });
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ key: 'WEB-4' }), 'WEB');
    toasts()[0]?.action?.onClick();
    expect(push).toHaveBeenCalledWith('/workspaces/team/projects/WEB/tasks/WEB-4');
  });

  it.each([true, false])(
    'shows the request still running when opened again, and closes with it (unmounted: %s)',
    async (isUnmounted) => {
      const { page, answer } = await closeWhileCreating(created, { isUnmounted });
      await page.reopen();
      expect(page.title()).toHaveValue('Another title');
      expect(page.title()).toHaveAttribute('readonly');
      answer();
      await page.closed();
      expect(toast).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('says nothing after a sign-out, %s', async (_name, nextUserSignsIn) => {
    const onCreated = vi.fn();
    const { page, answer } = await closeWhileCreating(created, { onCreated });
    const key = getTaskListQueryKey(SLUG, 'WEB');
    await leaveFromAnotherTab({ nextUserSignsIn });
    page.queryClient.setQueryData(key, []);
    answer();
    await waitFor(() => {
      expect(page.queryClient.isMutating()).toBe(0);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(toast).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(page.queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    await page.reopen();
    expect(page.title()).toHaveValue('Fix login');
  });
});

describe('the window of a message', () => {
  it('sends the message and tells of the task in the open window too', async () => {
    const api = useTasksApi();
    const page = openWindow({ sourceMessageId: SOURCE });
    await page.create();
    await page.closed();
    expect(api.sent[0]).toMatchObject({ sourceMessageId: SOURCE });
    expect(toasts().map(({ title }) => title)).toEqual(['Task WEB-1 created']);
  });

  it('is left alone by the window of another one', async () => {
    const api = useTasksApi(['stored, answer lost']);
    const first = openWindow();
    await first.create();
    await doubt();
    first.leave();
    const second = openWindow({ draft: { ...DRAFT, title: 'Other' } });
    expect(second.title()).toHaveValue('Other');
    expect(screen.queryByText(SAME)).not.toBeInTheDocument();
    await second.create();
    await second.closed();
    expect(api.sent[1]?.clientRequestId).not.toBe(api.sent[0]?.clientRequestId);
  });
});

// Its text was taken from no message, so no page has to confirm it.
it('works over a concealed page when it is no window of a message (UL-1128)', () => {
  renderWithApi(
    <Conceal isConcealed>
      <Page isUnmounted={false} />
    </Conceal>,
    { locale: 'en' },
  );
  expect(screen.getByLabelText(/^Title/).closest('.invisible')).toBeNull();
  expect(screen.getByRole('button', { name: 'Create task' })).toBeEnabled();
  expect(screen.queryByText(/once the page has loaded again/)).not.toBeInTheDocument();
});
