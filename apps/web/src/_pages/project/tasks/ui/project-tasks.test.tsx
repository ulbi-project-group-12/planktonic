import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { getTaskListQueryKey, sessionStore } from '@/shared/api';
import { renderWithApi, startTestSession, testRefreshOutage } from '@/shared/lib/testing';
import { ProjectTasks } from './project-tasks';
import { ProjectTasksPage } from './project-tasks-page';

const SLUG = 'task-list';
const KEY = 'WEB';
const url = `/api/workspaces/${SLUG}/projects/${KEY}/tasks`;
const AUTHOR_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec2';
const TASK_ID = '0198e99f-5b4d-7b3f-b58f-0e675c876ec1';

const notFoundMock = vi.fn(() => undefined as never);

vi.mock('next/navigation', () => ({
  notFound: () => notFoundMock(),
}));

function useTasksApi(tasks: unknown[]) {
  let posted: unknown;
  server.use(
    http.get(url, () => HttpResponse.json(tasks)),
    http.post(url, async ({ request }) => {
      posted = await request.json();
      const body = posted as { title: string; description: string };
      const task = {
        id: TASK_ID,
        key: 'WEB-1',
        number: 1,
        title: body.title,
        description: body.description,
        status: 'TODO',
        column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
        author: { id: AUTHOR_ID, name: 'Ann' },
        assignee: null,
        version: 1,
        priority: 'MEDIUM',
        dueAt: null,
      };
      tasks.push(task);
      return HttpResponse.json(task, { status: 201 });
    }),
  );
  return () => posted;
}

describe('ProjectTasks', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    sessionStore.setState({ accessToken: undefined });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('shows priority and deadline, marking an overdue one with text (UL-279)', async () => {
    useTasksApi([
      {
        id: TASK_ID,
        key: 'WEB-12',
        number: 12,
        title: 'Overdue task',
        description: '',
        status: 'TODO',
        author: { id: AUTHOR_ID, name: 'Ann' },
        assignee: null,
        version: 1,
        priority: 'URGENT',
        dueAt: '2020-01-01T09:00:00.000Z',
      },
    ]);

    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />);
    expect(await screen.findByText('Urgent')).toBeInTheDocument();
    expect(screen.getByText('Overdue')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Due' })).toBeInTheDocument();
  });

  it('lists tasks with key, status and author', async () => {
    useTasksApi([
      {
        id: TASK_ID,
        key: 'WEB-12',
        number: 12,
        title: 'Сделать список задач',
        description: '',
        status: 'TODO',
        column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
        author: { id: AUTHOR_ID, name: 'Анна' },
        assignee: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec3', name: 'Борис Петров' },
        version: 1,
        priority: 'MEDIUM',
        dueAt: null,
      },
      {
        id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec4',
        key: 'WEB-13',
        number: 13,
        title: 'Без исполнителя',
        description: '',
        status: 'TODO',
        author: { id: AUTHOR_ID, name: 'Анна' },
        assignee: null,
        version: 1,
        priority: 'MEDIUM',
        dueAt: null,
      },
    ]);

    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    // UL-276: the key is the way into the task card.
    expect(await screen.findByRole('link', { name: 'WEB-12' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`,
    );
    expect(screen.getByText('Сделать список задач')).toBeInTheDocument();
    expect(screen.getAllByText('Сделать')).toHaveLength(2);
    expect(screen.getAllByText('Анна')).toHaveLength(2);
    // UL-278: the assignee column — avatar initials and name, or «Не назначен».
    expect(screen.getByText('Борис Петров')).toBeInTheDocument();
    expect(screen.getByText('БП')).toBeInTheDocument();
    expect(screen.getByText('Не назначен')).toBeInTheDocument();
  });

  it('validates the title, creates a task in the modal and refreshes the list', async () => {
    const tasks: unknown[] = [];
    const posted = useTasksApi(tasks);
    const user = userEvent.setup();
    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    const empty = await screen.findByText('Задач пока нет');
    expect(empty).toHaveClass('px-3', 'py-8', 'text-center');
    await user.click(screen.getByRole('button', { name: 'Новая задача' }));
    await user.click(screen.getByRole('button', { name: 'Создать задачу' }));
    expect(await screen.findByText('Введите название задачи')).toBeInTheDocument();

    await user.type(screen.getByLabelText(/Название/), '  Первая задача  ');
    await user.type(screen.getByLabelText(/Описание/), 'Подробности');
    await user.click(screen.getByRole('button', { name: 'Создать задачу' }));

    await waitFor(() => {
      expect(posted()).toEqual({ title: 'Первая задача', description: 'Подробности' });
    });
    expect(await screen.findByText('WEB-1')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['an error', 500],
    ['a success', 201],
  ])(
    'keeps a reopened dialog untouched by %s that answers a cancelled submit late',
    async (_, status) => {
      // Set by the POST handler once the request is in flight: the test answers it by hand.
      let answer: ((response: Response) => void) | undefined;
      server.use(
        http.get(url, () => HttpResponse.json([])),
        http.post(
          url,
          () =>
            new Promise<Response>((resolve) => {
              answer = resolve;
            }),
        ),
      );
      const user = userEvent.setup();
      const { queryClient } = renderWithApi(
        <ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />,
        {
          locale: 'ru',
        },
      );

      await user.click(await screen.findByRole('button', { name: 'Новая задача' }));
      await user.type(screen.getByLabelText(/Название/), 'Первая попытка');
      await user.click(screen.getByRole('button', { name: 'Создать задачу' }));
      // The request of the first opening is really in flight before that opening is cancelled.
      await waitFor(() => {
        expect(answer).toBeDefined();
      });
      expect(queryClient.isMutating()).toBe(1);
      await user.click(screen.getByRole('button', { name: 'Отмена' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      await user.click(screen.getByRole('button', { name: 'Новая задача' }));
      await user.type(screen.getByLabelText(/Название/), 'Вторая попытка');
      expect(screen.getByRole('button', { name: 'Создать задачу' })).not.toBeDisabled();

      answer?.(
        status === 201
          ? HttpResponse.json(
              {
                id: TASK_ID,
                key: 'WEB-1',
                number: 1,
                title: 'Первая попытка',
                description: '',
                status: 'TODO',
                column: {
                  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1',
                  name: 'To do',
                  category: 'TODO',
                },
                author: { id: AUTHOR_ID, name: 'Ann' },
                version: 1,
                priority: 'MEDIUM',
                dueAt: null,
              },
              { status: 201 },
            )
          : HttpResponse.json(
              { statusCode: 500, code: 'server.internal', message: 'Internal', error: 'Error' },
              { status: 500 },
            ),
      );
      // The late answer is fully processed: the mutation has settled, and one task later every
      // continuation of `mutateAsync` (the dialog's then/catch/finally) has run and rendered.
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe(
        status === 201 ? 'success' : 'error',
      );

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByLabelText(/Название/)).toHaveValue('Вторая попытка');
      expect(screen.queryByText('Не удалось создать задачу')).not.toBeInTheDocument();
    },
  );

  it('keeps the create dialog and its draft when a background refetch of the list fails', async () => {
    let failing = false;
    server.use(
      http.get(url, () =>
        failing
          ? HttpResponse.json(
              { statusCode: 500, code: 'server.internal', message: 'Internal', error: 'Error' },
              { status: 500 },
            )
          : HttpResponse.json([]),
      ),
    );
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, {
      locale: 'ru',
    });
    const listKey = getTaskListQueryKey(SLUG, KEY);

    await user.click(await screen.findByRole('button', { name: 'Новая задача' }));
    await user.type(screen.getByLabelText(/Название/), 'Черновик');
    await user.type(screen.getByLabelText(/Описание/), 'Не потерять');

    // A focus refetch after staleTime, while the server is failing.
    failing = true;
    await act(() => queryClient.refetchQueries({ queryKey: listKey }));
    expect(queryClient.getQueryState(listKey)?.status).toBe('error');

    expect(await screen.findByText('Не удалось обновить задачи')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText(/Название/)).toHaveValue('Черновик');
    expect(screen.getByLabelText(/Описание/)).toHaveValue('Не потерять');
    expect(screen.queryByText('Не удалось загрузить задачи')).not.toBeInTheDocument();

    // The next refetch succeeds: the notice goes, the draft is still there.
    failing = false;
    await act(() => queryClient.refetchQueries({ queryKey: listKey }));
    await waitFor(() => {
      expect(screen.queryByText('Не удалось обновить задачи')).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Название/)).toHaveValue('Черновик');
    expect(screen.getByLabelText(/Описание/)).toHaveValue('Не потерять');
  });

  it('keeps the draft when the session cannot be refreshed, and creates one task afterwards', async () => {
    startTestSession();
    const tasks: unknown[] = [];
    const posted = useTasksApi(tasks);
    const user = userEvent.setup();
    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: 'Новая задача' }));
    await user.type(screen.getByLabelText(/Название/), 'Черновик');

    const outage = testRefreshOutage();
    server.use(...outage.handlers);
    await user.click(screen.getByRole('button', { name: 'Создать задачу' }));
    expect(await screen.findByText('Не удалось создать задачу')).toBeInTheDocument();
    await act(outage.end);
    expect(screen.getByLabelText(/Название/)).toHaveValue('Черновик');
    expect(posted()).toBeUndefined();

    await user.click(screen.getByRole('button', { name: 'Создать задачу' }));
    expect(await screen.findByText('WEB-1')).toBeInTheDocument();
    expect(tasks).toHaveLength(1);
  });

  it('still shows the full-page error when the first load fails, and recovers on retry', async () => {
    let failing = true;
    server.use(
      http.get(url, () =>
        failing
          ? HttpResponse.json(
              { statusCode: 500, code: 'server.internal', message: 'Internal', error: 'Error' },
              { status: 500 },
            )
          : HttpResponse.json([]),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Не удалось загрузить задачи' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Новая задача' })).not.toBeInTheDocument();

    failing = false;
    await user.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Задач пока нет')).toBeInTheDocument();
  });

  it('shows the forbidden state when access is lost after the list loaded', async () => {
    let denied = false;
    server.use(
      http.get(url, () =>
        denied
          ? HttpResponse.json(
              {
                statusCode: 403,
                code: 'task.read_forbidden',
                message: 'Task list forbidden',
                error: 'Forbidden',
              },
              { status: 403 },
            )
          : HttpResponse.json([]),
      ),
    );
    const { queryClient } = renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, {
      locale: 'ru',
    });
    expect(await screen.findByText('Задач пока нет')).toBeInTheDocument();

    denied = true;
    await act(() => queryClient.refetchQueries({ queryKey: getTaskListQueryKey(SLUG, KEY) }));

    expect(
      await screen.findByRole('heading', { name: 'Вы не можете видеть задачи этого проекта' }),
    ).toBeInTheDocument();
  });

  it('shows the forbidden state and a way back to the project', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'task.read_forbidden',
            message: 'Task list forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );

    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    expect(
      await screen.findByRole('heading', { name: 'Вы не можете видеть задачи этого проекта' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'К проекту' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}`,
    );
  });
});

describe('ProjectTasksPage', () => {
  beforeEach(() => notFoundMock.mockClear());

  it('rejects a malformed project key', async () => {
    await ProjectTasksPage({ params: Promise.resolve({ workspaceSlug: SLUG, projectKey: 'web' }) });
    expect(notFoundMock).toHaveBeenCalledOnce();
  });

  it('renders the list for a valid key', async () => {
    const element = await ProjectTasksPage({
      params: Promise.resolve({ workspaceSlug: SLUG, projectKey: KEY }),
    });
    expect(notFoundMock).not.toHaveBeenCalled();
    expect(element.type).toBe(ProjectTasks);
  });
});
