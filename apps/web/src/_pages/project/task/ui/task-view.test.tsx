import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { taskKeys } from '@/entities/task';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskPage } from './task-page';
import { TaskView } from './task-view';

const SLUG = 'task-view';
const KEY = 'WEB';
const AUTHOR_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec2';
const TASK_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';

const notFoundMock = vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});

vi.mock('next/navigation', () => ({
  notFound: () => notFoundMock(),
}));

const COLUMNS = [
  { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea2', name: 'In progress', category: 'IN_PROGRESS' },
  { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea3', name: 'QA', category: 'REVIEW' },
  { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea4', name: 'Done', category: 'DONE' },
] as const;

const taskBody = {
  id: TASK_ID,
  key: 'WEB-12',
  number: 12,
  title: 'Открыть карточку задачи',
  description: 'Первая строка\nВторая строка',
  status: 'IN_PROGRESS',
  column: COLUMNS[1],
  author: { id: AUTHOR_ID, name: 'Анна' },
  assignee: null,
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  blockedReason: null,
};

const BORIS = { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Борис Петров' };
const members = [{ id: AUTHOR_ID, name: 'Анна' }, BORIS];

/** The task the mocked server holds: `usePatchApi` answers change it. */
let stored: object;

/** What a later GET shows after this PATCH answer: the saved task, or the current one of a 409. */
async function storedAfter(answer: Response, before: object): Promise<object> {
  if (answer.ok) return (await answer.clone().json()) as object;
  if (answer.status !== 409) return before;
  return ((await answer.clone().json()) as { task: object }).task;
}

function useTaskApi(body: object = taskBody) {
  stored = body;
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, () =>
      HttpResponse.json(stored),
    ),
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/columns`, () => HttpResponse.json(COLUMNS)),
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/assignees`, () => HttpResponse.json(members)),
    // The history tab (UL-282) has its own spec; here it stays empty so random mock rows cannot
    // collide with the card's texts.
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12/events`, () =>
      HttpResponse.json({ events: [], nextCursor: null }),
    ),
  );
}

/** PATCH that answers with `respond(body)`; returns the bodies it received. */
interface PatchBody {
  version: number;
  assigneeId?: string | null;
  columnId?: string;
}

function usePatchApi(respond: (body: PatchBody) => Response) {
  const received: unknown[] = [];
  server.use(
    http.patch(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, async ({ request }) => {
      const body = (await request.json()) as PatchBody;
      received.push(body);
      const answer = respond(body);
      stored = await storedAfter(answer, stored);
      return answer;
    }),
  );
  return received;
}

async function pickAssignee(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: /Исполнитель/ }));
  await userEvent.click(screen.getByRole('option', { name }));
}

function useTaskError(status: 403 | 404) {
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, () =>
      HttpResponse.json(
        {
          statusCode: status,
          code: status === 404 ? 'task.not_found' : 'task.read_forbidden',
          message: 'error',
          error: 'error',
        },
        { status },
      ),
    ),
  );
}

const view = (taskKey = 'WEB-12') => (
  <TaskView workspaceSlug={SLUG} projectKey={KEY} taskKey={taskKey} />
);

describe('TaskView', () => {
  beforeEach(() => {
    notFoundMock.mockClear();
    sessionStore.setState({ accessToken: undefined });
  });

  it('shows a skeleton while the task loads', async () => {
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return HttpResponse.json(taskBody);
      }),
    );

    renderWithApi(view(), { locale: 'ru' });
    expect(screen.getByRole('status', { name: 'Загружаем задачу' })).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Открыть карточку задачи' }),
    ).toBeInTheDocument();
  });

  it('renders the key, title, description, author, status and creation date', async () => {
    useTaskApi();

    renderWithApi(view(), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Открыть карточку задачи' }),
    ).toBeInTheDocument();
    expect(screen.getByText('WEB-12')).toBeInTheDocument();
    expect(screen.getByText(/Первая строка/)).toBeInTheDocument();
    expect(screen.getByText('Анна')).toBeInTheDocument();
    expect(screen.getByText('В работе')).toBeInTheDocument();
    // next-intl 'dateTime' format, Russian: 30 нояб. 2026 г., 14:05 (UTC-shifted per tz).
    expect(screen.getByText(/2026/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Пул-реквесты' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К списку задач' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/tasks`,
    );
  });

  it('renders the source message block with author, preview and a link into the channel', async () => {
    useTaskApi({
      ...taskBody,
      sourceMessage: {
        messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
        channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
        authorName: 'Иван',
        preview: 'Нужно разобраться, почему падает логин',
        deleted: false,
        channelReadable: true,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    expect(await screen.findByRole('heading', { name: 'Исходное сообщение' })).toBeInTheDocument();
    expect(screen.getByText('Иван')).toBeInTheDocument();
    expect(screen.getByText('Нужно разобраться, почему падает логин')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Открыть в канале' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/channels/0198e99f-5b4d-7b3f-b58f-0e675c876ed2?message=0198e99f-5b4d-7b3f-b58f-0e675c876ed1`,
    );
  });

  it('shows «message deleted» without the text when the source was removed', async () => {
    useTaskApi({
      ...taskBody,
      sourceMessage: {
        messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
        channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
        authorName: null,
        preview: null,
        deleted: true,
        channelReadable: true,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    expect(await screen.findByText('Сообщение удалено.')).toBeInTheDocument();
    expect(screen.queryByText('Иван')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Открыть в канале' })).toBeInTheDocument();
  });

  it('hides the channel link when a deleted message sits in an unreadable channel', async () => {
    useTaskApi({
      ...taskBody,
      sourceMessage: {
        messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
        channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
        authorName: null,
        preview: null,
        deleted: true,
        channelReadable: false,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    // preview is null in both readable and unreadable tombstones, so only the server's
    // channelReadable keeps the dead-end link off the card.
    expect(await screen.findByText('Сообщение удалено.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Открыть в канале' })).not.toBeInTheDocument();
  });

  it('shows «no access» without the text when the channel is not readable', async () => {
    useTaskApi({
      ...taskBody,
      sourceMessage: {
        messageId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed1',
        channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ed2',
        authorName: null,
        preview: null,
        deleted: false,
        channelReadable: false,
      },
    });

    renderWithApi(view(), { locale: 'ru' });

    expect(
      await screen.findByText('Вы не можете читать канал этого сообщения.'),
    ).toBeInTheDocument();
    // The link would land on a channel the reader cannot open, so it is not rendered.
    expect(screen.queryByRole('link', { name: 'Открыть в канале' })).not.toBeInTheDocument();
  });

  it('renders no source message block for a task not created from a message', async () => {
    useTaskApi();

    renderWithApi(view(), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Открыть карточку задачи' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Исходное сообщение' })).not.toBeInTheDocument();
  });

  it('shows «not found» with a way back to the list on 404', async () => {
    useTaskError(404);

    renderWithApi(view(), { locale: 'ru' });

    expect(await screen.findByRole('heading', { name: 'Задача не найдена' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К списку задач' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/tasks`,
    );
  });

  it('shows «no access» on 403', async () => {
    useTaskError(403);

    renderWithApi(view(), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Вы не можете видеть задачи этого проекта' }),
    ).toBeInTheDocument();
    // The hint explains the way in instead of repeating the heading.
    expect(screen.getByText(/Попросите администратора проекта/)).toBeInTheDocument();
    expect(screen.getAllByText(/видеть задачи этого проекта/)).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'К списку задач' })).toBeInTheDocument();
  });

  it.each([
    [403, 'Вы не можете видеть задачи этого проекта'],
    [404, 'Задача не найдена'],
  ] as const)(
    'never brings a refused card back on a later failure after a %s (UL-817)',
    async (status, refusal) => {
      useTaskApi();
      const { queryClient } = renderWithApi(view(), { locale: 'ru' });
      const title = { name: 'Открыть карточку задачи' };
      await screen.findByRole('heading', title);
      const queryKey = taskKeys.detail(SLUG, KEY, 'WEB-12');
      const readAgain = () => act(() => queryClient.refetchQueries({ queryKey }));

      useTaskError(status);
      await readAgain();
      expect(await screen.findByRole('heading', { name: refusal })).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Загружаем задачу' })).not.toBeInTheDocument();
      expect(queryClient.getQueryData(queryKey)).toBeUndefined();

      for (const failure of [
        () => HttpResponse.json({ message: 'down' }, { status: 500 }),
        () => HttpResponse.error(),
      ]) {
        server.use(
          http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, () => failure()),
        );
        await readAgain();
        expect(await screen.findByRole('button', { name: 'Повторить' })).toBeInTheDocument();
        expect(screen.queryByRole('heading', title)).not.toBeInTheDocument();
      }

      useTaskApi();
      await readAgain();
      expect(await screen.findByRole('heading', title)).toBeInTheDocument();
    },
  );

  it('offers a retry on other errors', async () => {
    server.use(
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, () =>
        HttpResponse.json({ statusCode: 500, message: 'boom' }, { status: 500 }),
      ),
    );

    renderWithApi(view(), { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Не удалось загрузить задачу' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });

  it('shows «Не назначен» and assigns a project member through PATCH with the version (UL-278)', async () => {
    useTaskApi();
    const received = usePatchApi(({ assigneeId }) =>
      HttpResponse.json({ ...taskBody, assignee: assigneeId ? BORIS : null, version: 2 }),
    );

    renderWithApi(view(), { locale: 'ru' });
    expect(await screen.findByRole('button', { name: /Исполнитель/ })).toHaveTextContent(
      'Не назначен',
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
    });
    await pickAssignee('Борис Петров');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toHaveTextContent('Борис Петров');
    });
    expect(screen.getByText('БП')).toBeInTheDocument();
    expect(received).toEqual([{ version: 1, assigneeId: BORIS.id }]);
  });

  it('unassigns with null', async () => {
    useTaskApi({ ...taskBody, assignee: BORIS });
    const received = usePatchApi(() => HttpResponse.json({ ...taskBody, version: 2 }));

    renderWithApi(view(), { locale: 'ru' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
    });
    await pickAssignee('Не назначен');

    await waitFor(() => {
      expect(received).toEqual([{ version: 1, assigneeId: null }]);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toHaveTextContent('Не назначен');
    });
  });

  it('rolls back an assignee the server refuses, without a retry that cannot help', async () => {
    useTaskApi();
    const received = usePatchApi(() =>
      HttpResponse.json(
        {
          statusCode: 400,
          code: 'task.assignee_not_member',
          message: 'The assignee must be a member of the project',
          error: 'Bad Request',
        },
        { status: 400 },
      ),
    );

    renderWithApi(view(), { locale: 'ru' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
    });
    await pickAssignee('Борис Петров');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Не удалось сохранить исполнителя');
    expect(alert).toHaveTextContent('Исполнителем может быть только участник проекта.');
    expect(alert).toHaveTextContent('Борис Петров');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toHaveTextContent('Не назначен');
    });
    expect(screen.queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument();
    expect(received).toHaveLength(1);
  });

  it('offers a retry after a server failure and saves on it', async () => {
    useTaskApi();
    let fail = true;
    const received = usePatchApi(() =>
      fail
        ? HttpResponse.json(
            {
              statusCode: 500,
              code: 'server.internal',
              message: 'Internal server error',
              error: 'Internal Server Error',
            },
            { status: 500 },
          )
        : HttpResponse.json({ ...taskBody, assignee: BORIS, version: 2 }),
    );

    renderWithApi(view(), { locale: 'ru' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
    });
    await pickAssignee('Борис Петров');
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось сохранить исполнителя');

    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toHaveTextContent('Борис Петров');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(received).toEqual([
      { version: 1, assigneeId: BORIS.id },
      { version: 1, assigneeId: BORIS.id },
    ]);
  });

  it.each([
    {
      field: /Исполнитель/,
      list: 'assignees',
      failed: 'Не удалось сохранить исполнителя',
      before: 'Не назначен',
      chosen: BORIS.name,
      patch: { assigneeId: BORIS.id },
      saved: { ...taskBody, assignee: BORIS, version: 2 },
    },
    {
      field: /Статус/,
      list: 'columns',
      failed: 'Не удалось сохранить статус',
      before: 'В работе',
      chosen: 'QA',
      patch: { columnId: COLUMNS[2].id },
      saved: { ...taskBody, status: 'REVIEW', column: COLUMNS[2], version: 2 },
    },
  ])(
    'shows a failure when a closed card opens again, named without the $list (UL-827)',
    async (item) => {
      const button = () => screen.getByRole('button', { name: item.field });
      useTaskApi();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const sent = vi.fn();
      server.use(
        http.patch(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, async () => {
          sent();
          await held;
          return HttpResponse.json({ message: 'down' }, { status: 503 });
        }),
      );
      const first = renderWithApi(view(), { locale: 'ru' });
      await waitFor(() => {
        expect(button()).toBeEnabled();
      });
      await userEvent.click(button());
      await userEvent.click(screen.getByRole('option', { name: item.chosen }));
      await waitFor(() => {
        expect(sent).toHaveBeenCalled();
      });
      const { queryClient } = first;
      first.unmount();
      release();
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
      });
      // The list the name was taken from is gone, and does not load again.
      const list = `/api/workspaces/${SLUG}/projects/${KEY}/${item.list}`;
      queryClient.removeQueries({ queryKey: [list] });
      server.use(http.get(list, () => new Promise<never>(() => undefined)));

      renderWithApi(view(), { locale: 'ru', queryClient });
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(item.failed);
      expect(alert).toHaveTextContent(`Ваш вариант: «${item.chosen}»`);
      expect(button()).toHaveTextContent(item.before);
      expect(document.body).toHaveFocus();

      const received = usePatchApi(() => HttpResponse.json(item.saved));
      await userEvent.click(screen.getByRole('button', { name: 'Повторить' }));
      await waitFor(() => {
        expect(button()).toHaveTextContent(item.chosen);
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(received).toEqual([{ version: 1, ...item.patch }]);
    },
  );

  it('says that the server did not answer in time and opens the field again (UL-827)', async () => {
    useTaskApi();
    const sent = vi.fn();
    server.use(
      http.patch(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, () => {
        sent();
        return new Promise<never>(() => undefined);
      }),
    );
    renderWithApi(view(), { locale: 'ru' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.click(screen.getByRole('button', { name: /Исполнитель/ }));
      await user.click(screen.getByRole('option', { name: 'Борис Петров' }));
      await waitFor(() => {
        expect(sent).toHaveBeenCalled();
      });
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeDisabled();

      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Сервер слишком долго не отвечает. Возможно, изменение сохранилось.',
      );
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
      expect(sent).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  const pick = (field: string) => async (option: string) => {
    await userEvent.click(screen.getByRole('button', { name: field }));
    await userEvent.click(screen.getByRole('option', { name: option }));
  };
  const retype = (field: 'title' | 'description') => async (text: string) => {
    await userEvent.click(screen.getByRole('button', { name: `Edit ${field}` }));
    const editor = screen.getByRole('textbox', { name: `Task ${field}` });
    await userEvent.clear(editor);
    await userEvent.type(editor, text);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  };
  /** What the card shows in the field `name`. */
  const shownIn = (name: string) => {
    if (name === 'deadline') return screen.getByLabelText<HTMLInputElement>('Due').value;
    if (name === 'title') return screen.getByRole('heading', { level: 1 }).textContent;
    if (name === 'description') return screen.getByText('Second').textContent;
    const label = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
    return screen.getByRole('button', { name: label }).textContent;
  };
  const DAY_ONE = '2099-12-20T18:30';
  const DAY_TWO = '2099-12-21T18:30';
  const iso = (local: string) => new Date(local).toISOString();

  // One row per field: how to edit it, the two values entered, their PATCH bodies and the task
  // that has the first one.
  it.each([
    {
      name: 'title',
      edit: retype('title'),
      enter: ['First', 'Second'],
      patches: [{ title: 'First' }, { title: 'Second' }],
      landed: { title: 'First' },
      saved: { title: 'Second' },
    },
    {
      name: 'description',
      edit: retype('description'),
      enter: ['First', 'Second'],
      patches: [{ description: 'First' }, { description: 'Second' }],
      landed: { description: 'First' },
      saved: { description: 'Second' },
    },
    {
      name: 'assignee',
      edit: pick('Assignee'),
      enter: [BORIS.name, 'Анна'],
      patches: [{ assigneeId: BORIS.id }, { assigneeId: AUTHOR_ID }],
      landed: { assignee: BORIS },
      saved: { assignee: members.find(({ id }) => id === AUTHOR_ID) },
    },
    {
      name: 'status',
      edit: pick('Status'),
      enter: ['QA', 'Done'],
      patches: [{ columnId: COLUMNS[2].id }, { columnId: COLUMNS[3].id }],
      landed: { status: 'REVIEW', column: COLUMNS[2] },
      saved: { status: 'DONE', column: COLUMNS[3] },
    },
    {
      name: 'priority',
      edit: pick('Priority'),
      enter: ['High', 'Urgent'],
      patches: [{ priority: 'HIGH' }, { priority: 'URGENT' }],
      landed: { priority: 'HIGH' },
      saved: { priority: 'URGENT' },
    },
    {
      name: 'deadline',
      edit: (value: string) => {
        const input = screen.getByLabelText('Due');
        fireEvent.change(input, { target: { value } });
        fireEvent.blur(input);
        return Promise.resolve();
      },
      enter: [DAY_ONE, DAY_TWO],
      patches: [{ dueAt: iso(DAY_ONE) }, { dueAt: iso(DAY_TWO) }],
      landed: { dueAt: iso(DAY_ONE) },
      saved: { dueAt: iso(DAY_TWO) },
    },
  ])(
    'edits the $name again over the own value a lost save left on the server (UL-827)',
    async ({ name, edit, enter, patches, landed, saved }) => {
      useTaskApi();
      // The first save lands, but its answer is lost, and the card is read before it lands.
      const received = usePatchApi(({ version }) => {
        if (received.length === 1) return HttpResponse.json({ message: 'down' }, { status: 503 });
        const current = { ...taskBody, ...landed, version: 2 };
        return version === 1
          ? HttpResponse.json(
              {
                statusCode: 409,
                code: 'task.version_conflict',
                message: 'The task has been changed by someone else',
                error: 'Conflict',
                task: current,
              },
              { status: 409 },
            )
          : HttpResponse.json({ ...current, ...saved, version: 3 });
      });
      const { queryClient } = renderWithApi(view());
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Assignee' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Status' })).toBeEnabled();
      });

      await edit(enter[0] ?? '');
      await screen.findByRole('alert');
      await edit(enter[1] ?? '');
      await waitFor(() => {
        expect(received.length).toBeGreaterThan(1);
        expect(queryClient.isMutating()).toBe(0);
      });

      expect(received).toEqual([
        { version: 1, ...patches[0] },
        { version: 1, ...patches[1] },
        { version: 2, ...patches[1] },
      ]);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      // The card shows the second value, also once it is read again.
      await waitFor(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(shownIn(name)).toBe(enter[1]);
    },
  );

  it('re-sends at the newer version when a 409 changed only other fields', async () => {
    useTaskApi();
    const current = { ...taskBody, title: 'Переименовали', version: 3 };
    const received = usePatchApi(({ version }) =>
      version === 1
        ? HttpResponse.json(
            {
              statusCode: 409,
              code: 'task.version_conflict',
              message: 'The task has been changed by someone else',
              error: 'Conflict',
              task: current,
            },
            { status: 409 },
          )
        : HttpResponse.json({ ...current, assignee: BORIS, version: 4 }),
    );

    renderWithApi(view(), { locale: 'ru' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toBeEnabled();
    });
    await pickAssignee('Борис Петров');

    expect(await screen.findByRole('heading', { name: 'Переименовали' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Исполнитель/ })).toHaveTextContent('Борис Петров');
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(received).toEqual([
      { version: 1, assigneeId: BORIS.id },
      { version: 3, assigneeId: BORIS.id },
    ]);
  });

  it('speaks English in English', async () => {
    useTaskApi();

    renderWithApi(view());

    expect(
      await screen.findByRole('heading', { name: 'Открыть карточку задачи' }),
    ).toBeInTheDocument();
    expect(screen.getByText('In progress')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to tasks' })).toBeInTheDocument();
  });
});

describe('TaskPage', () => {
  beforeEach(() => {
    notFoundMock.mockClear();
  });

  it('calls notFound for a lowercase task key', async () => {
    await expect(
      TaskPage({
        params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY, taskKey: 'web-12' }),
      }),
    ).rejects.toThrow();
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('calls notFound for a task key without a number', async () => {
    await expect(
      TaskPage({
        params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY, taskKey: 'WEB' }),
      }),
    ).rejects.toThrow();
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('calls notFound for a key of another project', async () => {
    await expect(
      TaskPage({
        params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY, taskKey: 'PL-12' }),
      }),
    ).rejects.toThrow();
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('calls notFound for a key whose project part only starts like the route key', async () => {
    await expect(
      TaskPage({
        params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY, taskKey: 'WEBX-12' }),
      }),
    ).rejects.toThrow();
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('renders the view for a valid key', async () => {
    const element = await TaskPage({
      params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY, taskKey: 'WEB-12' }),
    });
    expect(notFoundMock).not.toHaveBeenCalled();
    expect(element.type).toBe(TaskView);
  });

  describe('status (UL-280)', () => {
    const statusButton = () => screen.getByRole('button', { name: 'Статус' });

    it('lists the project columns and changes the status in place', async () => {
      useTaskApi();
      const patches = usePatchApi(() =>
        HttpResponse.json({ ...taskBody, status: 'REVIEW', column: COLUMNS[2], version: 2 }),
      );
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });

      await waitFor(() => {
        expect(statusButton()).toBeEnabled();
      });
      expect(statusButton()).toHaveTextContent('В работе');
      await user.click(statusButton());
      expect(screen.getByRole('option', { name: 'Сделать' })).toBeInTheDocument();
      await user.click(screen.getByRole('option', { name: 'QA' }));

      await waitFor(() => {
        expect(statusButton()).toHaveTextContent('QA');
      });
      expect(patches).toEqual([{ version: 1, columnId: COLUMNS[2].id }]);
    });

    it('rolls back a refused change and retries it', async () => {
      useTaskApi();
      let fail = true;
      usePatchApi(() =>
        fail
          ? HttpResponse.json(
              { statusCode: 500, code: 'server.internal', message: 'Internal server error' },
              { status: 500 },
            )
          : HttpResponse.json({ ...taskBody, status: 'DONE', column: COLUMNS[3], version: 2 }),
      );
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });

      await waitFor(() => {
        expect(statusButton()).toBeEnabled();
      });
      await user.click(statusButton());
      await user.click(screen.getByRole('option', { name: 'Готово' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось сохранить статус');
      expect(statusButton()).toHaveTextContent('В работе');

      fail = false;
      await user.click(screen.getByRole('button', { name: 'Повторить' }));
      await waitFor(() => {
        expect(statusButton()).toHaveTextContent('Готово');
      });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('shows the task the api sent back on a 409', async () => {
      useTaskApi();
      usePatchApi(() =>
        HttpResponse.json(
          {
            statusCode: 409,
            code: 'task.version_conflict',
            message: 'The task has been changed by someone else',
            error: 'Conflict',
            task: { ...taskBody, status: 'TODO', column: COLUMNS[0], version: 3 },
          },
          { status: 409 },
        ),
      );
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });

      await waitFor(() => {
        expect(statusButton()).toBeEnabled();
      });
      await user.click(statusButton());
      await user.click(screen.getByRole('option', { name: 'Готово' }));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('Задачу успели изменить');
      expect(alert).toHaveTextContent('«Готово»');
      expect(statusButton()).toHaveTextContent('Сделать');
    });

    it('offers a retry when the project columns cannot be loaded', async () => {
      useTaskApi();
      let fail = true;
      server.use(
        http.get(`/api/workspaces/${SLUG}/projects/${KEY}/columns`, () =>
          fail
            ? HttpResponse.json(
                { statusCode: 500, code: 'server.internal', message: 'Internal server error' },
                { status: 500 },
              )
            : HttpResponse.json(COLUMNS),
        ),
      );
      const user = userEvent.setup();
      renderWithApi(view(), { locale: 'ru' });

      expect(await screen.findByText('Не удалось загрузить статусы проекта.')).toBeInTheDocument();
      expect(statusButton()).toBeDisabled();
      expect(statusButton()).toHaveTextContent('В работе');

      fail = false;
      await user.click(screen.getByRole('button', { name: 'Повторить' }));
      await waitFor(() => {
        expect(statusButton()).toBeEnabled();
      });
    });
  });
});
