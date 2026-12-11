import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '@/shared/api-mocks-node';
import { sessionStore } from '@/shared/api';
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

const taskBody = {
  id: TASK_ID,
  key: 'WEB-12',
  number: 12,
  title: 'Открыть карточку задачи',
  description: 'Первая строка\nВторая строка',
  status: 'IN_PROGRESS',
  author: { id: AUTHOR_ID, name: 'Анна' },
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
};

function useTaskApi(body: object = taskBody) {
  server.use(
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12`, () => HttpResponse.json(body)),
    // The history tab (UL-282) has its own spec; here it stays empty so random mock rows cannot
    // collide with the card's texts.
    http.get(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-12/events`, () =>
      HttpResponse.json({ events: [], nextCursor: null }),
    ),
  );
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
});
