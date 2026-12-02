import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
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
        author: { id: AUTHOR_ID, name: 'Ann' },
        version: 1,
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

  it('lists tasks with key, status and author', async () => {
    useTasksApi([
      {
        id: TASK_ID,
        key: 'WEB-12',
        number: 12,
        title: 'Сделать список задач',
        description: '',
        status: 'TODO',
        author: { id: AUTHOR_ID, name: 'Анна' },
        version: 1,
      },
    ]);

    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    expect(await screen.findByText('WEB-12')).toBeInTheDocument();
    expect(screen.getByText('Сделать список задач')).toBeInTheDocument();
    expect(screen.getByText('Сделать')).toBeInTheDocument();
    expect(screen.getByText('Анна')).toBeInTheDocument();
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

  it('keeps a reopened dialog untouched by the late answer of a cancelled submit', async () => {
    let answer: (response: Response) => void = () => undefined;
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
    renderWithApi(<ProjectTasks workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    await user.click(await screen.findByRole('button', { name: 'Новая задача' }));
    await user.type(screen.getByLabelText(/Название/), 'Первая попытка');
    await user.click(screen.getByRole('button', { name: 'Создать задачу' }));
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Новая задача' }));
    await user.type(screen.getByLabelText(/Название/), 'Вторая попытка');
    expect(screen.getByRole('button', { name: 'Создать задачу' })).not.toBeDisabled();

    answer(
      HttpResponse.json(
        { statusCode: 500, code: 'server.internal', message: 'Internal', error: 'Error' },
        { status: 500 },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText(/Название/)).toHaveValue('Вторая попытка');
    expect(screen.queryByText('Не удалось создать задачу')).not.toBeInTheDocument();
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
