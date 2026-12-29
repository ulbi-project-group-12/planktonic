import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, delay, http } from 'msw';
import { io } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import type { BoardResponse } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import {
  getConnectionState,
  getSocket,
  resetConnectionStore,
  resetSocket,
  sessionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { ProjectBoard } from './project-board';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const SLUG = 'board-page';
const KEY = 'WEB';
const url = `/api/workspaces/${SLUG}/projects/${KEY}/board`;

const columnIds = [
  '0198e99f-5b4d-7b3f-b58f-0e675c876ea1',
  '0198e99f-5b4d-7b3f-b58f-0e675c876ea2',
  '0198e99f-5b4d-7b3f-b58f-0e675c876ea3',
  '0198e99f-5b4d-7b3f-b58f-0e675c876ea4',
];

function card(number: number, title: string, position: string) {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-0e675c876e${String(number).padStart(2, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title,
    position,
    priority: 'MEDIUM' as const,
    assignee: null,
    dueAt: null,
    blockedReason: null,
    version: 1,
  };
}

function boardWith(tasks: BoardResponse['columns'][number]['tasks'][] = [[], [], [], []]) {
  const base = [
    { name: 'To do', category: 'TODO' },
    { name: 'In progress', category: 'IN_PROGRESS' },
    { name: 'Review', category: 'REVIEW' },
    { name: 'Done', category: 'DONE' },
  ] as const;
  return {
    columns: base.map((column, index) => ({
      id: columnIds[index] ?? '',
      ...column,
      position: `a${String(index)}`,
      tasks: tasks[index] ?? [],
    })),
  } satisfies BoardResponse;
}

function columnTitles(region: HTMLElement) {
  return within(region)
    .getAllByRole('heading', { level: 2 })
    .map((heading) => heading.textContent);
}

describe('ProjectBoard (UL-293)', () => {
  it('shows the four base columns and their tasks in the order the api answers', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json(
          // The api already orders by the byte-wise key: «Zz» comes before «a0».
          boardWith([
            [card(2, 'Вторая', 'Zz'), card(1, 'Первая', 'a0')],
            [],
            [card(3, 'Третья', 'a0')],
            [],
          ]),
        ),
      ),
    );
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />, { locale: 'ru' });

    const region = await screen.findByRole('region', { name: 'Доска проекта' });
    expect(columnTitles(region)).toEqual(['Сделать', 'В работе', 'На проверке', 'Готово']);
    const todo = within(region).getByRole('region', { name: 'Сделать' });
    expect(
      within(todo)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual([expect.stringContaining('WEB-2'), expect.stringContaining('WEB-1')]);
    expect(within(todo).getByText('2 задачи')).toBeInTheDocument();
    expect(within(todo).getByRole('link', { name: /Вторая/ })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/tasks/WEB-2`,
    );
    expect(within(region).getByRole('region', { name: 'В работе' })).toHaveTextContent('Задач нет');
    expect(screen.queryByText('Задач пока нет')).not.toBeInTheDocument();
  });

  it('shows a loading state until the board arrives', async () => {
    server.use(
      http.get(url, async () => {
        await delay(50);
        return HttpResponse.json(boardWith());
      }),
    );
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);
    expect(screen.getByRole('status', { name: 'Loading the board' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Project board' })).toBeInTheDocument();
  });

  it('shows the empty state with the columns and a way to the task list', async () => {
    server.use(http.get(url, () => HttpResponse.json(boardWith())));
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);

    expect(await screen.findByText('No tasks yet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to the task list' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}/tasks`,
    );
    expect(columnTitles(screen.getByRole('region', { name: 'Project board' }))).toEqual([
      'To do',
      'In progress',
      'Review',
      'Done',
    ]);
  });

  it('tells a reader outside the project that they have no access', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json(
          {
            statusCode: 403,
            code: 'task.read_forbidden',
            message: 'Forbidden',
            error: 'Forbidden',
          },
          { status: 403 },
        ),
      ),
    );
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);

    expect(
      await screen.findByRole('heading', { name: 'You can’t see the board of this project' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to project' })).toHaveAttribute(
      'href',
      `/workspaces/${SLUG}/projects/${KEY}`,
    );
    expect(screen.queryByRole('region', { name: 'Project board' })).not.toBeInTheDocument();
  });

  it('answers a missing project with «not found»', async () => {
    server.use(
      http.get(url, () =>
        HttpResponse.json(
          { statusCode: 404, code: 'project.not_found', message: 'Not found', error: 'Not Found' },
          { status: 404 },
        ),
      ),
    );
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
  });
});

describe('ProjectBoard and the first connect of the socket (UL-845)', () => {
  function LiveEvents() {
    useChannelAccessEvents();
    return null;
  }

  it('shows a move saved between its first read and the connect, with no event', async () => {
    const listeners = new Map<string, Set<() => void>>();
    const transport = {
      on(event: string, listener: () => void) {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
      },
      off(event: string, listener: () => void) {
        listeners.get(event)?.delete(listener);
      },
      io: { on: vi.fn(), off: vi.fn() },
      connected: false,
      active: true,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
    const moved = card(1, 'Moved meanwhile', 'a0');
    let board = boardWith([[moved], [], [], []]);
    let reads = 0;
    server.use(
      http.get(url, () => {
        reads += 1;
        return HttpResponse.json(board);
      }),
    );

    try {
      getSocket();
      sessionStore.setState({ accessToken: 'token' });
      renderWithApi(
        <>
          <LiveEvents />
          <ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />
        </>,
      );
      const todo = await screen.findByRole('region', { name: 'To do' });
      expect(within(todo).getByRole('link', { name: /Moved meanwhile/ })).toBeInTheDocument();

      board = boardWith([[], [moved], [], []]);
      act(() => {
        transport.connected = true;
        for (const listener of [...(listeners.get('connect') ?? [])]) listener();
      });

      const progress = screen.getByRole('region', { name: 'In progress' });
      expect(
        await within(progress).findByRole('link', { name: /Moved meanwhile/ }),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(getConnectionState()).toBe('connected');
      });
      // The whole cost on this screen: the board is read once more.
      expect(reads).toBe(2);
    } finally {
      sessionStore.setState({ accessToken: undefined });
      resetConnectionStore();
      resetSocket();
    }
  });
});
