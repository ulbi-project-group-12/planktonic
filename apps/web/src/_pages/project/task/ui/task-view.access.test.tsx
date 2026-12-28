import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_ADDED_EVENT, PROJECT_REMOVED_EVENT, TASK_UPDATED_EVENT } from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { useTaskRealtimeEvents } from '@/entities/task';
import {
  getConnectionState,
  getSocket,
  resetConnectionStore,
  resetSocket,
  sessionStore,
  useConnectionStore,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskView } from './task-view';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const project = { workspaceSlug: 'task-access', projectKey: 'WEB' };
const PROJECT_URL = '/api/workspaces/task-access/projects/WEB';
const TITLE = 'Open the task card';
const task = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: TITLE,
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Anna' },
  assignee: null,
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
};

const renamed = {
  id: '1',
  kind: 'TITLE',
  actorType: 'USER',
  actor: task.author,
  deliveryId: null,
  before: 'Secret old title',
  after: TITLE,
  createdAt: '2026-12-03T09:00:00.000Z',
};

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

/** The app's own listeners, as `ApiProviders` attaches them. */
function LiveEvents() {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
  return null;
}

/**
 * Opens the card, on a live connection unless `live` is false (then the socket has not connected
 * yet). `answers` holds the task reads while `hold` is set.
 */
async function openCard({ live = true } = {}) {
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
    task,
    hold: false,
    refuse: false,
    refuseHistory: false,
    holdMembers: false,
    fail: false,
    answers: [] as (() => void)[],
    failures: 0,
  };
  server.use(
    http.get(`${PROJECT_URL}/tasks/WEB-12`, async () => {
      if (reads.fail) {
        reads.failures += 1;
        return HttpResponse.json({ statusCode: 500, message: 'down' }, { status: 500 });
      }
      const { refuse } = reads;
      if (reads.hold) await new Promise<void>((resolve) => reads.answers.push(resolve));
      return refuse
        ? HttpResponse.json(
            { statusCode: 404, code: 'project.not_found', message: 'error' },
            { status: 404 },
          )
        : HttpResponse.json(reads.task);
    }),
    http.get(`${PROJECT_URL}/columns`, () => HttpResponse.json([task.column])),
    http.get(`${PROJECT_URL}/assignees`, async () => {
      if (reads.holdMembers) await new Promise(() => undefined);
      return HttpResponse.json([]);
    }),
    http.get(`${PROJECT_URL}/tasks/WEB-12/events`, () =>
      reads.refuseHistory
        ? HttpResponse.json(
            { statusCode: 404, code: 'project.not_found', message: 'error' },
            { status: 404 },
          )
        : HttpResponse.json({ events: [renamed], nextCursor: null }),
    ),
  );
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  renderWithApi(
    <>
      <LiveEvents />
      <TaskView {...project} taskKey="WEB-12" />
    </>,
  );
  const emit = (event: string, payload?: unknown) => {
    act(() => {
      transport.emit(event, payload);
    });
  };
  const connect = () => {
    transport.connected = true;
    emit('connect');
  };
  if (live) connect();
  await screen.findByRole('heading', { name: TITLE });
  if (live) {
    await waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
  }
  return { reads, emit, connect };
}

beforeEach(() => {
  sessionStore.setState({ accessToken: undefined });
  resetConnectionStore();
  resetSocket();
});

describe('TaskView and the end of a project membership (UL-772)', () => {
  it('keeps unsaved text on a late event of an ended membership and clears on the current one', async () => {
    const { reads, emit } = await openCard();
    await userEvent.click(screen.getByRole('button', { name: 'Edit title' }));
    const draft = screen.getByRole('textbox', { name: 'Task title' });
    await userEvent.type(draft, ' draft');

    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });
    // Held, so a card emptied in between cannot come back unnoticed before the check.
    reads.hold = true;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });

    // The server is asked again, and the open field stays as it is.
    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(draft).toBeInTheDocument();
    reads.answers[0]!();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(draft).toBeInTheDocument();
    expect(draft).toHaveValue(`${TITLE} draft`);

    // The current membership ends: the card goes before the server has answered.
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:02.000Z' });
    await waitFor(() => {
      expect(draft).not.toBeInTheDocument();
    });
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
  });

  it('keeps text typed after a return this tab never heard of, on a late event of the past (UL-300)', async () => {
    const { reads, emit } = await openCard();
    await userEvent.click(screen.getByRole('button', { name: 'Edit title' }));
    const draft = screen.getByRole('textbox', { name: 'Task title' });
    await userEvent.type(draft, ' draft');

    reads.hold = true;
    reads.task = { ...task, description: 'Written after the return' };
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });
    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });
    reads.answers[0]!();
    // The answer itself is on the screen.
    expect(await screen.findByText('Written after the return')).toBeInTheDocument();
    expect(draft).toBeInTheDocument();
    expect(draft).toHaveValue(`${TITLE} draft`);

    // A really lost access: the same event, and the card goes with the answer.
    reads.hold = false;
    reads.refuse = true;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:01.000Z' });
    expect(await screen.findByRole('heading', { name: 'Task not found' })).toBeInTheDocument();
    expect(draft).not.toBeInTheDocument();
  });

  it.each([
    ['after the refusal is shown', false],
    ['while the refused read is in flight', true],
  ])('brings the card back when project:added arrives %s', async (_case, inFlight) => {
    const { reads, emit } = await openCard();
    reads.refuse = true;
    reads.hold = inFlight;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });
    if (inFlight) {
      await waitFor(() => {
        expect(reads.answers).toHaveLength(1);
      });
    } else {
      await screen.findByRole('heading', { name: 'Task not found' });
    }

    reads.refuse = false;
    reads.hold = false;
    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });
    reads.answers[0]?.();

    expect(await screen.findByRole('heading', { name: TITLE })).toBeInTheDocument();
  });

  it('keeps a confirmed card and its text when a later read fails while the recheck still runs', async () => {
    const { reads, emit } = await openCard();
    await userEvent.click(screen.getByRole('button', { name: 'Edit title' }));
    const draft = screen.getByRole('textbox', { name: 'Task title' });
    await userEvent.type(draft, ' draft');
    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });

    // The recheck confirms the card, but its read of the assignees hangs.
    reads.hold = true;
    reads.holdMembers = true;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });
    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });
    reads.answers[0]!();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    reads.fail = true;
    emit(TASK_UPDATED_EVENT, {
      workspaceSlug: project.workspaceSlug,
      task: { key: 'WEB-12', projectKey: 'WEB', title: TITLE, status: 'TODO' },
      version: 2,
    });
    await waitFor(() => {
      expect(reads.failures).toBe(1);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(draft).toBeInTheDocument();
    expect(draft).toHaveValue(`${TITLE} draft`);
  });

  it('drops refused history at once while the read of the task still hangs', async () => {
    const { reads, emit } = await openCard();
    expect(await screen.findByText('Secret old title')).toBeInTheDocument();

    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });
    reads.hold = true;
    reads.refuseHistory = true;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });

    await waitFor(() => {
      expect(screen.queryByText('Secret old title')).not.toBeInTheDocument();
    });
    expect(reads.answers).toHaveLength(1);
    expect(screen.getByRole('heading', { name: TITLE })).toBeInTheDocument();
  });

  it('keeps unsaved text when a refusal from before project:added is still on its way', async () => {
    const { reads, emit } = await openCard();
    await userEvent.click(screen.getByRole('button', { name: 'Edit title' }));
    const draft = screen.getByRole('textbox', { name: 'Task title' });
    await userEvent.type(draft, ' draft');
    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });

    // Removed once more: the late event's recheck is refused, and its answer is slow.
    reads.hold = true;
    reads.refuse = true;
    emit(PROJECT_REMOVED_EVENT, { ...project, removedAt: '2026-12-21T10:00:00.000Z' });
    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });

    reads.hold = false;
    reads.refuse = false;
    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:03.000Z' });
    reads.answers[0]!();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(draft).toBeInTheDocument();
    expect(draft).toHaveValue(`${TITLE} draft`);
  });

  it.each([
    ['project:removed', PROJECT_REMOVED_EVENT, project],
    ['project:added', PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' }],
  ])(
    'stays syncing until the task is read when %s follows task:updated',
    async (_name, event, payload) => {
      const { reads, emit, connect } = await openCard();
      reads.hold = true;
      emit('disconnect', 'transport close');
      connect();
      await waitFor(() => {
        expect(reads.answers).toHaveLength(1);
      });

      // Its read replaces the one of the reconnect's catch-up, which then settles.
      emit(TASK_UPDATED_EVENT, {
        workspaceSlug: project.workspaceSlug,
        task: { key: 'WEB-12', projectKey: 'WEB', title: TITLE, status: 'TODO' },
        version: 2,
      });
      await waitFor(() => {
        expect(reads.answers).toHaveLength(2);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(getConnectionState()).toBe('syncing');

      emit(event, payload);
      await waitFor(() => {
        expect(reads.answers).toHaveLength(3);
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(getConnectionState()).toBe('syncing');

      reads.answers[2]!();
      await waitFor(() => {
        expect(getConnectionState()).toBe('connected');
      });
      expect(screen.getByRole('heading', { name: TITLE })).toBeInTheDocument();
    },
  );

  it('stays connected through a project:added outside a reconnect', async () => {
    const { reads, emit } = await openCard();
    const states: string[] = [];
    const Probe = () => {
      states.push(useConnectionStore((store) => store.state));
      return null;
    };
    renderWithApi(<Probe />);
    reads.hold = true;
    emit(TASK_UPDATED_EVENT, {
      workspaceSlug: project.workspaceSlug,
      task: { key: 'WEB-12', projectKey: 'WEB', title: TITLE, status: 'TODO' },
      version: 2,
    });
    await waitFor(() => {
      expect(reads.answers).toHaveLength(1);
    });

    emit(PROJECT_ADDED_EVENT, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });
    await waitFor(() => {
      expect(reads.answers).toHaveLength(2);
    });
    reads.answers[1]!();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(new Set(states)).toEqual(new Set(['connected']));
  });
});

describe('TaskView and the first connect of the socket (UL-845)', () => {
  it('keeps a value still being saved on the card through the read of the first connect', async () => {
    const { reads, connect } = await openCard({ live: false });
    let answer: () => void = () => undefined;
    server.use(
      http.patch(`${PROJECT_URL}/tasks/WEB-12`, async () => {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return HttpResponse.json({ ...task, title: `${TITLE} mine`, version: 2 });
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Edit title' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Task title' }), ' mine{Enter}');
    expect(await screen.findByRole('heading', { name: `${TITLE} mine` })).toBeInTheDocument();

    // Somebody else changed the description before the socket was there.
    reads.task = { ...task, description: 'Written by somebody else' };
    connect();

    expect(await screen.findByText('Written by somebody else')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: `${TITLE} mine` })).toBeInTheDocument();
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });
});
