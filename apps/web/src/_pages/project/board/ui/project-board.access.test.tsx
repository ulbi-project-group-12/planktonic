import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_ADDED_EVENT, PROJECT_REMOVED_EVENT, type BoardResponse } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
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
vi.mock('next/navigation', () => ({
  usePathname: () => '/board',
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const project = { workspaceSlug: 'board-access', projectKey: 'WEB' };
const BOARD_URL = '/api/workspaces/board-access/projects/WEB/board';
const TITLE = 'Draw the access matrix';

const board = {
  columns: [
    {
      id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1',
      name: 'To do',
      category: 'TODO',
      position: 'a0',
      tasks: [
        {
          id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
          key: 'WEB-1',
          number: 1,
          title: TITLE,
          position: 'a0',
          priority: 'MEDIUM',
          assignee: null,
          dueAt: null,
          blockedReason: null,
          version: 1,
        },
      ],
    },
  ],
} satisfies BoardResponse;

type Handler = (...args: unknown[]) => void;

function emitter() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on(event: string, listener: Handler) {
      const set = listeners.get(event) ?? new Set<Handler>();
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: string, listener: Handler) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
}

/** Opens the board with its card on a live connection, with the app's own socket listeners. */
async function openBoard() {
  const transport = {
    ...emitter(),
    io: emitter(),
    connected: false,
    active: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  const reads = {
    count: 0,
    hold: false,
    refusal: undefined as { status: number; code: string } | undefined,
    answers: [] as (() => void)[],
  };
  server.use(
    http.get(BOARD_URL, async () => {
      reads.count += 1;
      const { refusal } = reads;
      if (reads.hold) await new Promise<void>((resolve) => reads.answers.push(resolve));
      return refusal
        ? HttpResponse.json(
            { statusCode: refusal.status, code: refusal.code, message: 'error' },
            { status: refusal.status },
          )
        : HttpResponse.json(board);
    }),
  );
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  let queryClient!: QueryClient;
  function App() {
    useChannelAccessEvents();
    useTaskRealtimeEvents();
    queryClient = useQueryClient();
    return <ProjectBoard {...project} />;
  }
  renderWithApi(<App />);
  const emit = (event: string, payload?: unknown) => {
    act(() => {
      transport.emit(event, payload);
    });
  };
  transport.connected = true;
  emit('connect');
  await screen.findByText(TITLE);
  await waitFor(() => {
    expect(getConnectionState()).toBe('connected');
  });
  return { reads, emit, queryClient };
}

beforeEach(() => {
  sessionStore.setState({ accessToken: undefined });
  resetConnectionStore();
  resetSocket();
});

describe('ProjectBoard and the end of a project membership (UL-300)', () => {
  it.each([
    [403, 'task.read_forbidden', 'You can’t see the board of this project'],
    [404, 'project.not_found', 'Project not found'],
  ])('clears an open board when the server answers %i', async (status, code, heading) => {
    const { reads, emit } = await openBoard();
    reads.refusal = { status, code };
    reads.hold = true;

    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });

    // This tab does not know when the membership began: the answer decides.
    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    reads.answers[0]!();

    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to project' })).toHaveAttribute(
      'href',
      '/workspaces/board-access/projects/WEB',
    );
    expect(screen.queryByRole('region', { name: 'Project board' })).not.toBeInTheDocument();
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
  });

  it('clears an open board before the answer when the membership that ended is known', async () => {
    const { reads, emit } = await openBoard();
    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T09:00:00.000Z' });
    reads.hold = true;

    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });

    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
  });

  it('leaves the board alone when the membership of another project ends', async () => {
    const { reads, emit, queryClient } = await openBoard();
    // A read that the event did start would stay in flight and be seen below.
    reads.hold = true;

    emit(PROJECT_REMOVED_EVENT, {
      ...project,
      projectKey: 'API',
      removedAt: '2026-12-21T10:00:00.000Z',
    });
    // One macrotask: the handler's chain of cancel, reset and refetch is all microtasks.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(queryClient.isFetching()).toBe(0);
    expect(reads.count).toBe(1);
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  });

  it('ends on "not found" when a removal from the workspace names every project in one burst', async () => {
    const { reads, emit, queryClient } = await openBoard();
    reads.refusal = { status: 404, code: 'project.not_found' };

    const removedAt = '2026-12-22T10:00:00.000Z';
    for (const projectKey of ['API', 'OPS', 'WEB']) {
      emit(PROJECT_REMOVED_EVENT, { ...project, projectKey, removedAt });
    }

    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    // Only the event about this project reads the board again.
    expect(reads.count).toBe(2);
  });
});
