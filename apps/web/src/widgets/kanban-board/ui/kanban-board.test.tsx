import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BoardResponse,
  type BoardTask,
  type MoveTaskRequest,
  TASK_MOVED_EVENT,
  type TaskStatus,
} from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { useBoard, useTaskRealtimeEvents } from '@/entities/task';
import { resetConnectionStore, resetSocket } from '@/shared/api';
import { mockMoveTask } from '@/shared/api-mocks';
import { server } from '@/shared/api-mocks-node';
import {
  holdAnswer,
  leaveFromAnotherTab,
  renderWithApi,
  startTestSession,
} from '@/shared/lib/testing';
import { Toaster } from '@/shared/ui/toast';
import { KanbanBoard } from './kanban-board';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
// jsdom does not implement scrollIntoView; the board calls it after a move from a card's menu.
Element.prototype.scrollIntoView = vi.fn();

const PAST = '2020-01-01T00:00:00.000Z';

function task(number: number, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-${String(number).padStart(12, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title: `Task ${String(number)}`,
    position: `a${String(number)}`,
    priority: 'MEDIUM',
    assignee: null,
    dueAt: null,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

function board(columns: Partial<Record<TaskStatus, BoardTask[]>>): BoardResponse {
  const names: Record<TaskStatus, string> = {
    TODO: 'To do',
    IN_PROGRESS: 'In progress',
    REVIEW: 'Review',
    DONE: 'Done',
  };
  return {
    columns: (Object.keys(names) as TaskStatus[]).map((category, index) => ({
      id: `0198e99f-5b4d-7b3f-b58f-0e675c876ea${String(index)}`,
      name: names[category],
      category,
      position: `a${String(index)}`,
      tasks: columns[category] ?? [],
    })),
  };
}

function Board({ data, isShown }: { data: BoardResponse; isShown?: (task: BoardTask) => boolean }) {
  return <KanbanBoard board={data} workspaceSlug="alpha-team" projectKey="WEB" isShown={isShown} />;
}

function column(name: string) {
  return screen.getByRole('region', { name });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('KanbanBoard', () => {
  it('gives each card the category of its own column: overdue in To do, not in Done', () => {
    renderWithApi(
      <Board
        data={board({ TODO: [task(1, { dueAt: PAST })], DONE: [task(2, { dueAt: PAST })] })}
      />,
      { locale: 'ru' },
    );

    expect(within(column('Сделать')).getByText('Просрочено')).toBeInTheDocument();
    expect(within(column('Готово')).getByText('WEB-2')).toBeInTheDocument();
    expect(within(column('Готово')).queryByText('Просрочено')).not.toBeInTheDocument();
  });

  it('runs one clock for the whole board, not one timer per card', () => {
    vi.useFakeTimers({ now: new Date('2030-01-01T00:00:00.000Z') });
    const soon = '2030-01-01T00:01:30.000Z';
    const tasks = Array.from({ length: 50 }, (_, index) => task(index + 1, { dueAt: soon }));
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const { unmount } = renderWithApi(<Board data={board({ TODO: tasks })} />, { locale: 'ru' });

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Просрочено')).not.toBeInTheDocument();

    // The deadline passes while the board is open: every card turns overdue without a reload.
    act(() => {
      vi.advanceTimersByTime(2 * 60_000);
    });
    expect(screen.getAllByText('Просрочено')).toHaveLength(50);

    unmount();
    expect(clearIntervalSpy).toHaveBeenCalledWith(setIntervalSpy.mock.results[0]?.value);
  });

  it('re-checks the deadlines at once when the tab is shown again', () => {
    vi.useFakeTimers({ now: new Date('2030-01-01T00:00:00.000Z') });
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const tasks = [1, 2, 3].map((n) => task(n, { dueAt: '2030-01-01T00:00:30.000Z' }));
    const { unmount } = renderWithApi(<Board data={board({ TODO: tasks })} />, { locale: 'ru' });
    const visibilityListeners = () =>
      addSpy.mock.calls.filter(([type]) => type === 'visibilitychange');
    expect(visibilityListeners()).toHaveLength(1);

    // The tab slept past the deadline; its interval has not fired yet.
    vi.setSystemTime(new Date('2030-01-01T00:00:45.000Z'));
    expect(screen.queryByText('Просрочено')).not.toBeInTheDocument();
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(screen.getAllByText('Просрочено')).toHaveLength(3);

    unmount();
    expect(removeSpy).toHaveBeenCalledWith('visibilitychange', visibilityListeners()[0]?.[1]);
  });
});

const boardUrl = '/api/workspaces/alpha-team/projects/WEB/board';
const moveUrl = '/api/workspaces/alpha-team/projects/WEB/tasks/:taskKey/move';

const first = task(1, { version: 3 });
const second = task(2);
const third = task(3);
const start = board({ TODO: [first, second], IN_PROGRESS: [third] });
const moved = board({ TODO: [second], IN_PROGRESS: [third, { ...first, version: 4 }] });
const progressId = start.columns[1]?.id;
const reviewId = start.columns[2]?.id;
const doneId = start.columns[3]?.id;

/** The board as the page shows it: read from the api, so a re-read changes the screen. */
function LiveBoard({ isShown }: { isShown?: (task: BoardTask) => boolean }) {
  const { data } = useBoard('alpha-team', 'WEB');
  return data ? <Board data={data} isShown={isShown} /> : null;
}

/** `LiveBoard` of a project the test chooses. */
function LiveProject({ projectKey }: { projectKey: string }) {
  const { data } = useBoard('alpha-team', projectKey);
  return data ? (
    <KanbanBoard board={data} workspaceSlug="alpha-team" projectKey={projectKey} />
  ) : null;
}

interface SentMove {
  taskKey: string;
  body: MoveTaskRequest;
}
type MoveAnswer = (sent: SentMove, api: { current: BoardResponse }) => Response | Promise<Response>;

/** Does the move on the board the next read answers, and answers it as the api does. */
const accepted: MoveAnswer = ({ taskKey, body }, api) => {
  const done = mockMoveTask(api.current, taskKey, body);
  if (!done) throw new Error(`no ${taskKey} on the board`);
  api.current = done.board;
  return HttpResponse.json(done.answer);
};

/**
 * The api of one board: `current` is what a read answers, `answer` what a move does. Every move
 * and read is recorded.
 */
function serve(answer: MoveAnswer) {
  const api = { current: start, reads: 0, moves: [] as SentMove[], answer };
  server.use(
    http.get(boardUrl, () => {
      api.reads += 1;
      return HttpResponse.json(api.current);
    }),
    http.post<{ taskKey: string }, MoveTaskRequest>(moveUrl, async ({ params, request }) => {
      const sent = { taskKey: params.taskKey, body: await request.json() };
      api.moves.push(sent);
      return api.answer(sent, api);
    }),
  );
  return api;
}

/** Holds every move until `next()` lets the oldest one be answered. */
function holdMoves(api: ReturnType<typeof serve>, answer: MoveAnswer = accepted) {
  const held: ((answer: MoveAnswer) => void)[] = [];
  api.answer = async (sent) => {
    const now = await new Promise<MoveAnswer>((resolve) => held.push(resolve));
    return now(sent, api);
  };
  return async (now = answer) => {
    await waitFor(() => {
      expect(held).not.toHaveLength(0);
    });
    await act(async () => {
      held.shift()?.(now);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
}

function refusal(status: number, code: string) {
  const answer: MoveAnswer = () =>
    HttpResponse.json({ statusCode: status, code, message: code, error: code }, { status });
  return answer;
}

/**
 * jsdom has no `DragEvent` and no `DataTransfer`. The library reads mouse coordinates and
 * `dataTransfer`, so a `MouseEvent` that carries a stand-in for the latter is enough.
 */
function drag(type: string, target: Element | Document, dataTransfer = transfer()) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function transfer() {
  const data = new Map<string, string>();
  return {
    types: [] as string[],
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    setDragImage: () => undefined,
    dropEffect: 'none',
  };
}

const cardLink = (name: RegExp) => screen.getByRole('link', { name });
const region = (name: string) => screen.getByRole('region', { name });

/** Picks the card up, brings it over the column and drops it there. */
function dragTo(card: Element, target: Element) {
  drag('dragstart', card);
  drag('dragenter', target);
  drag('dragover', target);
  drag('drop', target);
}

async function renderLive() {
  const view = renderWithApi(<LiveBoard />);
  await screen.findByRole('link', { name: /Task 1/ });
  return view;
}

describe('moving a card by dragging (UL-296)', () => {
  // A drag that a failed test left open would block every later one: the library runs one at a time.
  afterEach(() => {
    fireEvent(window, new MouseEvent('dragend'));
  });

  it('highlights the column under the card and moves the card to its end', async () => {
    const api = serve(accepted);
    await renderLive();
    const target = region('In progress');

    drag('dragstart', cardLink(/Task 1/));
    expect(target).not.toHaveAttribute('data-drag-over');
    // Over a card of the column is still over the column.
    drag('dragenter', cardLink(/Task 3/));
    drag('dragover', cardLink(/Task 3/));
    expect(target).toHaveAttribute('data-drag-over', 'true');
    expect(region('To do')).not.toHaveAttribute('data-drag-over');

    api.current = moved;
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    drag('drop', cardLink(/Task 3/));
    expect(target).not.toHaveAttribute('data-drag-over');

    await waitFor(() => {
      expect(within(target).getByRole('link', { name: /Task 1/ })).toBeInTheDocument();
    });
    expect(api.moves).toEqual([
      {
        taskKey: 'WEB-1',
        body: { toColumnId: progressId, beforeId: third.id, afterId: null, version: 3 },
      },
    ]);
    expect(api.reads).toBe(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'WEB-1 moved to In progress, place 2 of 2',
      );
    });
  });

  it('stops the columns from snapping while a card is dragged, however the drag ends', async () => {
    serve(accepted);
    const view = await renderLive();
    const scroller = () => region('Project board');
    const pickUp = async () => {
      expect(scroller()).toHaveClass('snap-x', 'snap-mandatory');
      drag('dragstart', cardLink(/Task 1/));
      await waitFor(() => {
        expect(scroller()).not.toHaveClass('snap-mandatory');
      });
      expect(scroller()).not.toHaveClass('snap-x');
    };

    // Escape and a cancelled drag both end with «dragend» on the card.
    await pickUp();
    drag('dragend', cardLink(/Task 1/));
    // A drop outside the columns.
    await pickUp();
    drag('drop', document.body);
    await pickUp();
    // On its own place, so no move is sent that would refuse the next pick-up.
    drag('dragenter', cardLink(/Task 1/));
    drag('drop', cardLink(/Task 1/));

    await pickUp();
    view.unmount();
    await renderLive();
    expect(scroller()).toHaveClass('snap-x', 'snap-mandatory');
  });

  /**
   * jsdom has no layout: the board is scrolled by 101px and «Done» starts 250px into the view.
   * `scrollTo` stands for the browser scrolling under the drag.
   */
  function layOutBoard() {
    const scroller = region('Project board');
    let left = 101;
    const scrolled = vi.fn();
    Object.defineProperty(scroller, 'scrollLeft', { get: () => left, set: scrolled });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0));
    vi.spyOn(region('Done'), 'getBoundingClientRect').mockReturnValue(new DOMRect(270, 0));
    const scrollTo = (next: number) => {
      left = next;
    };
    return { scrolled, scrollTo };
  }

  it('leaves the board where it is after a drag that did not scroll it, refused or not', async () => {
    const api = serve(refusal(403, 'task.write_forbidden'));
    await renderLive();
    const { scrolled } = layOutBoard();

    dragTo(cardLink(/Task 1/), region('Done'));

    await screen.findByRole('alert');
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });
    expect(scrolled).not.toHaveBeenCalled();
    expect(api.moves).toHaveLength(1);
  });

  it('shows the column of a drop after the drag has scrolled the board', async () => {
    const api = serve(accepted);
    await renderLive();
    const { scrolled, scrollTo } = layOutBoard();
    const target = region('Done');
    const pickUp = () => {
      scrollTo(101);
      drag('dragstart', cardLink(/Task 1/));
      scrollTo(180);
    };

    // Escape and a drop outside the columns scroll nothing back.
    pickUp();
    drag('dragenter', target);
    drag('dragend', cardLink(/Task 1/));
    pickUp();
    drag('dragenter', document.body);
    drag('drop', document.body);
    expect(scrolled).not.toHaveBeenCalled();

    pickUp();
    drag('dragenter', target);
    drag('drop', target);
    expect(scrolled.mock.calls).toEqual([[430]]);
    // Let the move finish here: a request still on its way would reach the next test's api.
    await waitFor(() => {
      expect(api.moves).toHaveLength(1);
    });
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });
  });

  /** The board of a second project, with a card of its own. */
  function serveApp() {
    server.use(
      http.get('/api/workspaces/alpha-team/projects/APP/board', () =>
        HttpResponse.json(board({ TODO: [task(7)] })),
      ),
    );
  }

  it('never shows a refusal on another board', async () => {
    serve(refusal(403, 'task.write_forbidden'));
    serveApp();
    // Both are read first: switching to a cached one keeps the component mounted.
    const view = renderWithApi(<LiveProject projectKey="APP" />);
    await screen.findByRole('link', { name: /Task 7/ });
    view.rerender(<LiveProject projectKey="WEB" />);
    await screen.findByRole('link', { name: /Task 1/ });
    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');

    view.rerender(<LiveProject projectKey="APP" />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    view.rerender(<LiveProject projectKey="WEB" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
  });

  it('keeps the columns of another board closed to the card', async () => {
    const api = serve(accepted);
    serveApp();
    renderWithApi(
      <>
        <LiveProject projectKey="WEB" />
        <LiveProject projectKey="APP" />
      </>,
    );
    await screen.findByRole('link', { name: /Task 7/ });
    const card = await screen.findByRole('link', { name: /Task 1/ });
    const [own, other] = screen.getAllByRole('region', { name: 'Done' });
    if (!own || !other) throw new Error('two boards expected');

    drag('dragstart', card);
    drag('dragenter', other);
    expect(other).not.toHaveAttribute('data-drag-over');
    drag('drop', other);
    expect(api.moves).toEqual([]);

    // The same drag over its own board is taken.
    dragTo(card, own);
    await waitFor(() => {
      expect(api.moves).toHaveLength(1);
    });
  });

  it('changes nothing for a drop outside the columns, a cancelled drag or the card’s own place', async () => {
    const api = serve(accepted);
    await renderLive();

    drag('dragstart', cardLink(/Task 1/));
    drag('dragenter', region('In progress'));
    drag('dragenter', document.body);
    expect(region('In progress')).not.toHaveAttribute('data-drag-over');
    // The browser must not handle the dropped link itself (it may open it).
    expect(drag('drop', document.body).defaultPrevented).toBe(true);

    drag('dragstart', cardLink(/Task 1/));
    drag('dragenter', region('In progress'));
    drag('dragend', cardLink(/Task 1/));
    expect(region('In progress')).not.toHaveAttribute('data-drag-over');

    dragTo(cardLink(/Task 2/), region('To do'));
    dragTo(cardLink(/Task 1/), cardLink(/Task 1/));

    // A move after all of these is the first request the api sees.
    dragTo(cardLink(/Task 2/), region('Done'));
    await waitFor(() => {
      expect(api.moves.map(({ taskKey }) => taskKey)).toEqual(['WEB-2']);
    });
  });

  it('keeps the card busy until the server answers, and lets others be dragged', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderLive();

    dragTo(cardLink(/Task 1/), region('Done'));
    // At once, before any re-render.
    expect(drag('dragstart', cardLink(/Task 2/)).defaultPrevented).toBe(false);
    drag('dragend', cardLink(/Task 2/));
    await waitFor(() => {
      expect(cardLink(/Task 1/)).toHaveAttribute('aria-busy', 'true');
    });
    expect(cardLink(/Task 2/)).not.toHaveAttribute('aria-busy');
    expect(screen.getByRole('status')).toHaveTextContent('Moving WEB-1');

    await answerNext();
    expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    expect(api.moves).toHaveLength(1);
  });

  it.each([
    ['a version conflict', refusal(409, 'task.version_conflict'), 'Somebody else changed'],
    ['a lost right', refusal(403, 'task.write_forbidden'), 'cannot create or edit tasks'],
    ['a neighbour that left', refusal(400, 'task.move_neighbor_invalid'), 'Somebody else changed'],
    ['no connection', () => HttpResponse.error(), 'No answer from the server'],
  ])('says why after %s and reads the board again', async (_name, answer, text) => {
    const api = serve(answer);
    await renderLive();

    dragTo(cardLink(/Task 1/), region('Done'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Couldn’t move WEB-1');
    expect(alert).toHaveTextContent(text);
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });
    expect(api.reads).toBe(2);
    expect(within(region('To do')).getByRole('link', { name: /Task 1/ })).toBeInTheDocument();

    fireEvent.click(within(alert).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('fails at once when the browser is offline, instead of sending the move later', async () => {
    const api = serve(accepted);
    await renderLive();
    onlineManager.setOnline(false);
    try {
      dragTo(cardLink(/Task 1/), region('Done'));
      expect(await screen.findByRole('alert')).toHaveTextContent('No answer from the server');
      expect(api.moves).toEqual([]);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('shows a refusal at once and frees the card, before the board has been read again', async () => {
    const api = serve(refusal(403, 'task.write_forbidden'));
    await renderLive();
    const read = holdAnswer(() => HttpResponse.json(start));
    server.use(http.get(boardUrl, read.handler));

    dragTo(cardLink(/Task 1/), region('Done'));

    expect(await screen.findByRole('alert')).toHaveTextContent('cannot create or edit tasks');
    await read.asked;
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });
    expect(within(region('To do')).getByRole('link', { name: /Task 1/ })).toBeInTheDocument();
    expect(api.moves).toHaveLength(1);
    read.answer();
  });

  it('clears the refusal at the next try', async () => {
    const api = serve(refusal(403, 'task.write_forbidden'));
    await renderLive();
    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });

    api.answer = accepted;
    dragTo(cardLink(/Task 1/), region('Done'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('WEB-1 moved');
    });
  });

  it('touches nothing for an answer that comes after sign-out', async () => {
    startTestSession();
    const held = holdAnswer(() => new HttpResponse(null, { status: 403 }));
    const api = serve(accepted);
    server.use(http.post(moveUrl, held.handler));
    const { queryClient } = await renderLive();
    dragTo(cardLink(/Task 1/), region('Done'));
    await held.asked;

    await act(() => leaveFromAnotherTab());
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    held.answer();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.reads).toBe(1);
  });

  it('does not let a card without a version be dragged (an older api)', async () => {
    const api = serve(accepted);
    const old: Partial<BoardTask> = { ...first };
    delete old.version;
    api.current = board({ TODO: [old as BoardTask, second] });
    await renderLive();

    expect(cardLink(/Task 1/)).not.toHaveAttribute('draggable', 'true');
    expect(cardLink(/Task 2/)).toHaveAttribute('draggable', 'true');
    dragTo(cardLink(/Task 1/), region('Done'));
    expect(region('Done')).not.toHaveAttribute('data-drag-over');
    expect(api.moves).toEqual([]);
  });

  it('does not override somebody who moved the card away and back during the drag', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderLive();

    drag('dragstart', cardLink(/Task 1/));
    api.current = moved;
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(
        within(region('In progress')).getByRole('link', { name: /Task 1/ }),
      ).toBeInTheDocument();
    });
    api.current = board({ TODO: [{ ...first, version: 5 }, second], IN_PROGRESS: [third] });
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(within(region('To do')).getByRole('link', { name: /Task 1/ })).toBeInTheDocument();
    });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    expect(api.moves).toEqual([]);
  });

  it('does not override somebody who moved the card while it was dragged', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderLive();

    drag('dragstart', cardLink(/Task 1/));
    api.current = moved;
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(
        within(region('In progress')).getByRole('link', { name: /Task 1/ }),
      ).toBeInTheDocument();
    });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    await waitFor(() => {
      expect(api.reads).toBe(3);
    });
    expect(api.moves).toEqual([]);
  });

  it('says so when the card left the board while it was dragged', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderLive();

    drag('dragstart', cardLink(/Task 1/));
    api.current = board({ TODO: [second], IN_PROGRESS: [third] });
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /Task 1/ })).not.toBeInTheDocument();
    });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Couldn’t move WEB-1');
    expect(alert).toHaveTextContent('Somebody else changed');
    await waitFor(() => {
      expect(api.reads).toBe(3);
    });
    expect(api.moves).toEqual([]);
  });

  it('sends the newest version when only other fields changed during the drag', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderLive();

    drag('dragstart', cardLink(/Task 1/));
    api.current = board({
      TODO: [{ ...first, title: 'Task 1 renamed', version: 9 }, second],
      IN_PROGRESS: [third],
    });
    await act(() => queryClient.invalidateQueries());
    await screen.findByRole('link', { name: /renamed/ });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    await waitFor(() => {
      expect(api.moves.map(({ body }) => body.version)).toEqual([9]);
    });
  });
});

describe('dropping a card between two cards (UL-297)', () => {
  afterEach(() => {
    fireEvent(window, new MouseEvent('dragend'));
  });

  const todoId = start.columns[0]?.id;
  const [a, b, c] = [task(1, { version: 3 }), task(2), task(3)];
  const three = board({ TODO: [a, b, c] });

  const item = (link: Element) => {
    const found = link.closest('li');
    if (!found) throw new Error('a card outside a list item');
    return found;
  };

  /** jsdom has no layout: every card gets a slot of 100px with an 8px gap below it. */
  function layOutCards() {
    for (const [index, link] of screen.getAllByRole('link').entries()) {
      vi.spyOn(link, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, index * 108, 200, 100),
      );
    }
  }

  function over(target: Element, clientY: number, type = 'dragover') {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
    Object.defineProperty(event, 'dataTransfer', { value: transfer() });
    act(() => {
      target.dispatchEvent(event);
      // The library tells the targets about a move once a frame.
      vi.advanceTimersToNextFrame();
    });
  }

  async function renderThree() {
    const api = serve(accepted);
    api.current = three;
    const view = await renderLive();
    layOutCards();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    return { api, ...view };
  }

  const lines = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-drop-edge]')].map((line) => [
      /Task \d/.exec(line.parentElement?.textContent ?? '')?.[0],
      line.getAttribute('data-drop-edge'),
    ]);

  it('shows the line at the half under the pointer and sends the pair', async () => {
    const { api, container } = await renderThree();

    drag('dragstart', cardLink(/Task 1/));
    // No line on the card in the hand.
    over(cardLink(/Task 1/), 10, 'dragenter');
    over(cardLink(/Task 1/), 10);
    expect(lines(container)).toEqual([]);
    over(cardLink(/Task 3/), 226, 'dragenter');
    over(cardLink(/Task 3/), 226);
    expect(lines(container)).toEqual([['Task 3', 'top']]);
    // A token of the theme: an unknown colour would leave the line transparent.
    expect(container.querySelector('[data-drop-edge]')).toHaveClass('bg-brand-primary');
    over(cardLink(/Task 2/), 200, 'dragenter');
    over(cardLink(/Task 2/), 200);
    expect(lines(container)).toEqual([['Task 2', 'bottom']]);
    over(cardLink(/Task 2/), 200, 'drop');

    expect(lines(container)).toEqual([]);
    vi.useRealTimers();
    await waitFor(() => {
      expect(api.moves).toEqual([
        {
          taskKey: 'WEB-1',
          body: { toColumnId: todoId, beforeId: b.id, afterId: c.id, version: 3 },
        },
      ]);
    });
  });

  it('draws only the cards the page lets through and still moves on the whole board', async () => {
    const api = serve(accepted);
    api.current = three;
    renderWithApi(<LiveBoard isShown={({ id }) => id !== b.id} />);
    await screen.findByRole('link', { name: /Task 1/ });
    expect(screen.queryByRole('link', { name: /Task 2/ })).not.toBeInTheDocument();
    expect(within(region('To do')).getByText('2 tasks')).toBeInTheDocument();
    layOutCards();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });

    // Above «Task 3» on the screen: between it and the hidden «Task 2», where the api expects it.
    drag('dragstart', cardLink(/Task 1/));
    over(cardLink(/Task 3/), 118, 'dragenter');
    over(cardLink(/Task 3/), 118);
    over(cardLink(/Task 3/), 118, 'drop');
    vi.useRealTimers();
    await waitFor(() => {
      expect(api.moves).toEqual([
        {
          taskKey: 'WEB-1',
          body: { toColumnId: todoId, beforeId: b.id, afterId: c.id, version: 3 },
        },
      ]);
    });
  });

  it('takes a drop in the padding beside a card as next to that card', async () => {
    const { api } = await renderThree();

    drag('dragstart', cardLink(/Task 1/));
    // Beside a card the pointer is on the list item, not on the link.
    const beside = item(cardLink(/Task 2/));
    over(beside, 120, 'dragenter');
    over(beside, 120);
    over(beside, 120, 'drop');
    vi.useRealTimers();

    // Over «Task 2» is where «Task 1» stands already; a drop at the end would be sent.
    drag('dragstart', cardLink(/Task 3/));
    drag('dragenter', item(cardLink(/Task 1/)));
    drag('drop', item(cardLink(/Task 1/)));
    await waitFor(() => {
      expect(api.moves.map(({ taskKey }) => taskKey)).toEqual(['WEB-3']);
    });
  });

  /** Somebody else moves a card inside «To do»: the board read after it has the new order. */
  const reordered = (...tasks: BoardTask[]) => board({ TODO: tasks });

  it('refuses a new order for a card that somebody else has reordered during the drag', async () => {
    const { api, queryClient } = await renderThree();
    vi.useRealTimers();

    drag('dragstart', cardLink(/Task 1/));
    api.current = reordered(b, { ...a, position: 'a25', version: 4 }, c);
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(screen.getAllByRole('link')[0]).toHaveTextContent('Task 2');
    });
    // To the start: a place the card does not stand in, so without the check it would be sent.
    drag('dragenter', cardLink(/Task 2/));
    drag('drop', cardLink(/Task 2/));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    await waitFor(() => {
      expect(api.reads).toBe(3);
    });
    expect(api.moves).toEqual([]);
  });

  it('keeps the gap under the column header for the first card', async () => {
    await renderThree();
    const [head, next] = screen.getAllByRole('listitem');
    // jsdom has no layout: the item reaches up to the header by these, the e2e test drops there.
    expect(head).toHaveClass('first:-mt-2', 'first:pt-3');
    expect(next).toHaveClass('first:-mt-2', 'first:pt-3');
  });

  it('keeps the card for the gap beside it, and takes the end further down', async () => {
    const { api, container } = await renderThree();
    const target = region('To do');

    drag('dragstart', cardLink(/Task 3/));
    over(cardLink(/Task 1/), 10, 'dragenter');
    over(cardLink(/Task 1/), 10);
    expect(lines(container)).toEqual([['Task 1', 'top']]);
    // Straight from the upper half into the gap below, which belongs to the card's list item.
    over(item(cardLink(/Task 1/)), 102);
    expect(lines(container)).toEqual([['Task 1', 'bottom']]);
    expect(target).not.toHaveAttribute('data-drop-end');
    over(target, 500);
    expect(lines(container)).toEqual([]);
    // The column says it: the line is drawn under its last card.
    expect(target).toHaveAttribute('data-drop-end', 'true');
    over(target, 500, 'drop');
    vi.useRealTimers();

    // «Task 3» is last already, so the drop above sent nothing: the next one is the first.
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    drag('dragstart', cardLink(/Task 1/));
    // Far below the cards: without a `clientY` the pointer would be on the first one.
    over(target, 500, 'dragenter');
    over(target, 500, 'drop');
    vi.useRealTimers();
    await waitFor(() => {
      expect(api.moves).toEqual([
        {
          taskKey: 'WEB-1',
          body: { toColumnId: todoId, beforeId: c.id, afterId: null, version: 3 },
        },
      ]);
    });
  });

  it('refuses a place next to a card that left during the drag', async () => {
    const { api, queryClient } = await renderThree();
    const target = region('To do');

    drag('dragstart', cardLink(/Task 1/));
    over(cardLink(/Task 3/), 226, 'dragenter');
    over(cardLink(/Task 3/), 226);
    vi.useRealTimers();
    api.current = board({ TODO: [a, b], DONE: [c] });
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(within(region('Done')).getByRole('link', { name: /Task 3/ })).toBeInTheDocument();
    });
    // Dropped before the pointer has moved: the place is still next to the card that left.
    drag('drop', target);

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    await waitFor(() => {
      expect(api.reads).toBe(3);
    });
    expect(api.moves).toEqual([]);
  });

  it('takes the place from the answer, whether or not the board can be read after it', async () => {
    const { api } = await renderThree();
    vi.useRealTimers();
    server.use(http.get(boardUrl, () => HttpResponse.error()));

    drag('dragstart', cardLink(/Task 1/));
    drag('dragenter', cardLink(/Task 3/));
    drag('drop', cardLink(/Task 3/));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('WEB-1 moved to To do, place 2 of 3');
    });
    expect(api.moves).toHaveLength(1);
  });

  it('keeps the words of a move when one of a board shown before is answered later', async () => {
    const appTask = task(7);
    const app = { current: board({ TODO: [appTask] }) };
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    api.current = three;
    server.use(
      http.get('/api/workspaces/alpha-team/projects/APP/board', () =>
        HttpResponse.json(app.current),
      ),
      http.post('/api/workspaces/alpha-team/projects/APP/tasks/:taskKey/move', () => {
        app.current = board({ DONE: [appTask] });
        const done = app.current.columns[3]?.id;
        return HttpResponse.json({ ...appTask, column: { id: done }, version: 2 });
      }),
    );
    // Both boards are read first: switching to a cached one keeps the component mounted.
    const view = renderWithApi(<LiveProject projectKey="APP" />);
    await screen.findByRole('link', { name: /Task 7/ });
    view.rerender(<LiveProject projectKey="WEB" />);
    await screen.findByRole('link', { name: /Task 1/ });
    dragTo(cardLink(/Task 1/), region('Done'));
    await waitFor(() => {
      expect(api.moves).toHaveLength(1);
    });

    view.rerender(<LiveProject projectKey="APP" />);
    await screen.findByRole('link', { name: /Task 7/ });
    dragTo(cardLink(/Task 7/), region('Done'));
    const said = 'WEB-7 moved to Done, place 1 of 1';
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(said);
    });
    await answerNext();
    expect(view.queryClient.isMutating()).toBe(0);
    expect(screen.getByRole('status')).toHaveTextContent(said);
  });

  it('lets a drop through the open error while a card is dragged', async () => {
    serve(refusal(403, 'task.write_forbidden'));
    await renderLive();
    dragTo(cardLink(/Task 1/), region('Done'));
    const wrapper = (await screen.findByRole('alert')).parentElement;
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });
    expect(wrapper).not.toHaveClass('pointer-events-none');

    drag('dragstart', cardLink(/Task 2/));
    await waitFor(() => {
      expect(wrapper).toHaveClass('pointer-events-none');
    });
    drag('dragend', cardLink(/Task 2/));
    await waitFor(() => {
      expect(wrapper).not.toHaveClass('pointer-events-none');
    });
  });

  it('keeps the focus on a card that the move takes to another column', async () => {
    const api = serve(accepted);
    await renderLive();
    const card = cardLink(/Task 1/);
    act(() => {
      card.focus();
    });
    api.current = moved;

    dragTo(card, region('In progress'));

    await waitFor(() => {
      expect(within(region('In progress')).getByRole('link', { name: /Task 1/ })).toHaveFocus();
    });
    expect(cardLink(/Task 1/)).not.toBe(card);
  });

  it('does not let the page follow a card that somebody else moves', async () => {
    serve(accepted);
    await renderLive();
    // Scroll anchoring is layout, which jsdom lacks: without it the browser follows the card.
    expect(region('Project board')).toHaveClass('[overflow-anchor:none]');
  });
});

let listeners: Map<string, Set<(payload: unknown) => void>>;

function emit(event: string, payload?: unknown) {
  act(() => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
  });
}

/** Call it in a `describe`: the socket of the app is one the test speaks through (`emit`). */
function fakeSocket() {
  beforeEach(() => {
    listeners = new Map();
    const transport = {
      on: (event: string, listener: (payload: unknown) => void) => {
        listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
      },
      off: (event: string, listener: (payload: unknown) => void) => {
        listeners.get(event)?.delete(listener);
      },
      io: { on: vi.fn(), off: vi.fn() },
      connected: true,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  });

  afterEach(() => {
    resetSocket();
    resetConnectionStore();
  });
}

/** The app's own listeners, as `ApiProviders` attaches them. */
function LiveEvents() {
  useChannelAccessEvents();
  useTaskRealtimeEvents();
  return null;
}

async function renderSignedIn() {
  startTestSession();
  const view = renderWithApi(
    <>
      <LiveEvents />
      <LiveBoard />
    </>,
  );
  await screen.findByRole('link', { name: /Task 1/ });
  return view;
}

function moveArrives(card: BoardTask, change: object) {
  emit(TASK_MOVED_EVENT, {
    workspaceSlug: 'alpha-team',
    projectKey: 'WEB',
    taskId: card.id,
    taskKey: card.key,
    columnId: doneId,
    position: 'a5',
    version: card.version + 1,
    ...change,
  });
}

const titles = (name: string) =>
  within(region(name))
    .queryAllByRole('link')
    .map((link) => /Task \d/.exec(link.textContent)?.[0]);

describe('moves of other people on the open board (UL-299)', () => {
  const todoId = start.columns[0]?.id;
  fakeSocket();
  afterEach(() => {
    fireEvent(window, new MouseEvent('dragend'));
  });

  it('moves the card at once and reads nothing', async () => {
    const api = serve(accepted);
    await renderSignedIn();

    moveArrives(first, {});
    await waitFor(() => {
      expect(titles('Done')).toEqual(['Task 1']);
    });
    expect(titles('To do')).toEqual(['Task 2']);
    expect(api.reads).toBe(1);
  });

  it('keeps the newer place when a read that predates the move is answered later', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderSignedIn();
    const held = holdAnswer(() =>
      HttpResponse.json(board({ TODO: [first, { ...second, title: 'Task 2 renamed' }] })),
    );
    server.use(http.get(boardUrl, held.handler));
    const read = queryClient.invalidateQueries();
    await held.asked;

    moveArrives(first, {});
    await waitFor(() => {
      expect(titles('Done')).toEqual(['Task 1']);
    });
    held.answer();
    await act(() => read);

    // The read has landed, and the card did not go back with it.
    expect(await screen.findByRole('link', { name: /renamed/ })).toBeInTheDocument();
    expect(titles('Done')).toEqual(['Task 1']);
    expect(api.reads).toBe(1);
  });

  it('refuses the drop of a card that an event took out of its column during the drag', async () => {
    const api = serve(accepted);
    await renderSignedIn();

    drag('dragstart', cardLink(/Task 1/));
    moveArrives(first, { columnId: progressId });
    await waitFor(() => {
      expect(titles('In progress')).toEqual(['Task 3', 'Task 1']);
    });
    // Back again: the user still chose a column for a card they saw elsewhere.
    moveArrives(first, { columnId: todoId, version: 5 });
    await waitFor(() => {
      expect(titles('To do')).toEqual(['Task 2', 'Task 1']);
    });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    expect(api.moves).toEqual([]);
  });

  it('asks for nothing when the event already put the card where it is dropped', async () => {
    const api = serve(accepted);
    await renderSignedIn();

    drag('dragstart', cardLink(/Task 1/));
    moveArrives(first, {});
    await waitFor(() => {
      expect(titles('Done')).toEqual(['Task 1']);
    });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    expect(region('Done')).not.toHaveAttribute('data-drag-over');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    // A move after it is the first one the api sees.
    dragTo(cardLink(/Task 2/), region('In progress'));
    await waitFor(() => {
      expect(api.moves.map(({ taskKey }) => taskKey)).toEqual(['WEB-2']);
    });
  });

  it('drops the card with its newest version after a move inside its column', async () => {
    const api = serve(accepted);
    await renderSignedIn();

    drag('dragstart', cardLink(/Task 1/));
    moveArrives(first, { columnId: todoId });
    await waitFor(() => {
      expect(titles('To do')).toEqual(['Task 2', 'Task 1']);
    });
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    await waitFor(() => {
      expect(api.moves.map(({ body }) => body.version)).toEqual([4]);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('sends the version of the picture the user saw when a change of the card was missed', async () => {
    const api = serve(refusal(409, 'task.version_conflict'));
    await renderSignedIn();
    const held = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    server.use(http.get('/api/workspaces/alpha-team/projects/WEB/tasks/WEB-1', held.handler));

    // Version 4 (another assignee, say) never came; version 5 is a move inside the column.
    moveArrives(first, { columnId: todoId, version: 5 });
    await held.asked;
    await waitFor(() => {
      expect(titles('To do')).toEqual(['Task 2', 'Task 1']);
    });
    dragTo(cardLink(/Task 1/), region('Done'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    expect(api.moves.map(({ body }) => body.version)).toEqual([3]);
    held.answer();
    await waitFor(() => {
      expect(cardLink(/Task 1/)).not.toHaveAttribute('aria-busy');
    });
  });

  it('lets a drag, the scroll and the focus be when another card moves', async () => {
    const api = serve(accepted);
    await renderSignedIn();
    const scrolledTo = new Set<number>();
    Object.defineProperty(region('Project board'), 'scrollLeft', {
      get: () => 101,
      // React puts the same place back when it returns the focus to an element it has moved.
      set: (left: number) => scrolledTo.add(left),
    });
    const card = cardLink(/Task 1/);
    act(() => {
      card.focus();
    });

    drag('dragstart', card);
    drag('dragenter', region('In progress'));
    // Above the dragged card in its own column: its element may be moved in the page.
    moveArrives(third, { columnId: todoId, position: 'Zz' });
    await waitFor(() => {
      expect(titles('To do')).toEqual(['Task 3', 'Task 1', 'Task 2']);
    });
    moveArrives(second, { columnId: todoId, position: 'Zy' });
    await waitFor(() => {
      expect(titles('To do')).toEqual(['Task 2', 'Task 3', 'Task 1']);
    });
    // And into the column under the card.
    moveArrives(second, { columnId: progressId, version: 3 });
    await waitFor(() => {
      expect(titles('In progress')).toEqual(['Task 2']);
    });

    expect(cardLink(/Task 1/)).toBe(card);
    expect(card).toHaveFocus();
    expect(region('In progress')).toHaveAttribute('data-drag-over', 'true');
    drag('drop', region('In progress'));
    await waitFor(() => {
      expect(api.moves).toEqual([
        {
          taskKey: 'WEB-1',
          body: { toColumnId: progressId, beforeId: second.id, afterId: null, version: 3 },
        },
      ]);
    });
    expect([...scrolledTo].filter((left) => left !== 101)).toEqual([]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('takes the echo of its own move that comes before the answer', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await waitFor(() => {
      expect(titles('Done')).toEqual(['Task 1']);
    });
    const card = cardLink(/Task 1/);

    moveArrives(first, { position: 'Zz' });
    expect(cardLink(/Task 1/)).toHaveAttribute('aria-busy', 'true');
    await answerNext();

    expect(card).not.toHaveAttribute('aria-busy');
    // The same element all the time: it has never left the column.
    expect(cardLink(/Task 1/)).toBe(card);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(api.reads).toBe(2);
    });
  });

  it('shows nothing new for the echo of its own move', async () => {
    const api = serve(accepted);
    await renderSignedIn();
    api.current = board({ TODO: [second], DONE: [{ ...first, version: 4 }] });
    dragTo(cardLink(/Task 1/), region('Done'));
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('WEB-1 moved to Done, place 1 of 1');
    });
    const card = cardLink(/Task 1/);

    moveArrives(first, {});

    expect(cardLink(/Task 1/)).toBe(card);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(api.reads).toBe(2);

    // Somebody else takes it on: that is not this user's move, so nothing new is said.
    moveArrives(first, { columnId: progressId, version: 5 });
    await waitFor(() => {
      expect(titles('Done')).toEqual([]);
    });
    expect(screen.getByRole('status')).toHaveTextContent('WEB-1 moved to Done, place 1 of 1');
  });

  it('reads the board once after a reconnect: the moves sent meanwhile are lost', async () => {
    const api = serve(accepted);
    await renderSignedIn();
    emit('connect');

    emit('disconnect', 'transport close');
    api.current = moved;
    emit('connect');

    await waitFor(() => {
      expect(titles('In progress')).toEqual(['Task 3', 'Task 1']);
    });
    expect(api.reads).toBe(2);
  });

  it('stops listening at sign-out', async () => {
    serve(accepted);
    await renderSignedIn();
    expect(listeners.get(TASK_MOVED_EVENT)?.size).toBe(1);

    await act(() => leaveFromAnotherTab());

    expect(listeners.get(TASK_MOVED_EVENT)?.size).toBe(0);
  });
});

describe('moving without waiting for the server (UL-298)', () => {
  fakeSocket();
  afterEach(() => {
    fireEvent(window, new MouseEvent('dragend'));
    onlineManager.setOnline(true);
  });

  const noAnswer: MoveAnswer = () => HttpResponse.error();
  const unavailable = refusal(503, 'server.internal');
  const conflict = refusal(409, 'task.version_conflict');
  /** Done, but the answer never comes. */
  const lostAnswer: MoveAnswer = async (sent, api) => {
    await accepted(sent, api);
    return HttpResponse.error();
  };

  const alerts = () => screen.queryAllByRole('alert').map((alert) => alert.textContent);
  const retry = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  };
  const versions = (api: ReturnType<typeof serve>) => api.moves.map(({ body }) => body.version);
  const sentKeys = (api: ReturnType<typeof serve>) => api.moves.map(({ taskKey }) => taskKey);
  const settled = (queryClient: QueryClient) =>
    act(async () => {
      // The read that follows an answer starts a moment after it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await vi.waitFor(() => {
        expect(queryClient.isMutating() + queryClient.isFetching()).toBe(0);
      });
    });
  /** The next render after a drop: nothing has been answered. */
  const shows = (name: string, cards: string[]) =>
    waitFor(() => {
      expect(titles(name)).toEqual(cards);
    });

  it('shows the card in its new place before the answer, and never moves it back', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();

    dragTo(cardLink(/Task 1/), region('In progress'));
    await shows('In progress', ['Task 3', 'Task 1']);
    expect(titles('To do')).toEqual(['Task 2']);
    const card = cardLink(/Task 1/);

    await answerNext();
    // The echo after the answer.
    moveArrives(first, { columnId: progressId, position: 'a3V' });
    await settled(queryClient);
    expect(titles('In progress')).toEqual(['Task 3', 'Task 1']);
    // The same element: it was not taken away for a moment either.
    expect(cardLink(/Task 1/)).toBe(card);
    expect(screen.getByRole('status')).toHaveTextContent(
      'WEB-1 moved to In progress, place 2 of 2',
    );
    expect(alerts()).toEqual([]);
  });

  it('takes the answer although the last read of the board has failed', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderSignedIn();
    server.use(http.get(boardUrl, () => new HttpResponse(null, { status: 500 })));
    await act(() => queryClient.invalidateQueries());

    dragTo(cardLink(/Task 1/), region('Done'));
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('WEB-1 moved to Done, place 1 of 1');
    });
    await settled(queryClient);
    expect(titles('Done')).toEqual(['Task 1']);
    // And back: the board in the cache still has it there.
    dragTo(cardLink(/Task 1/), region('To do'));
    await waitFor(() => {
      expect(versions(api)).toEqual([3, 4]);
    });
  });

  it.each([
    ['a server error', unavailable],
    ['no answer', noAnswer],
  ])('puts the card back after %s, and Retry sends the same place', async (_name, answer) => {
    const api = serve(answer);
    const { queryClient } = await renderSignedIn();

    dragTo(cardLink(/Task 1/), region('Done'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
    await shows('To do', ['Task 1', 'Task 2']);
    await settled(queryClient);

    api.answer = accepted;
    retry();
    await shows('Done', ['Task 1']);
    expect(alerts()).toEqual([]);
    await settled(queryClient);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(api.moves[1]).toEqual(api.moves[0]);
  });

  it('reads the board again after a 409, names the reason and offers no Retry', async () => {
    serve((sent, server) => {
      server.current = board({ TODO: [second], REVIEW: [{ ...first, version: 4 }] });
      return conflict(sent, server);
    });
    const { queryClient } = await renderSignedIn();

    dragTo(cardLink(/Task 1/), region('Done'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    await shows('Review', ['Task 1']);
    await settled(queryClient);
    expect(titles('Done')).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(alerts()).toHaveLength(1);
  });

  it('resolves the place again when the cards around it have moved apart', async () => {
    const api = serve((sent, server) => {
      server.current = board({ TODO: [first, second], IN_PROGRESS: [third, task(4)] });
      return refusal(400, 'task.move_neighbors_not_adjacent')(sent, server);
    });
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('In progress'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    await screen.findByRole('link', { name: /Task 4/ });

    api.answer = accepted;
    retry();
    await settled(queryClient);
    expect(api.moves.map(({ body }) => body.beforeId)).toEqual([third.id, task(4).id]);
    expect(alerts()).toEqual([]);
  });

  it('puts the card at the end on Retry when the one it was next to has left the column', async () => {
    const api = serve((sent, server) => {
      server.current = board({ TODO: [first, second], REVIEW: [third], IN_PROGRESS: [task(4)] });
      return refusal(400, 'task.move_neighbor_invalid')(sent, server);
    });
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), cardLink(/Task 3/));
    await screen.findByRole('alert');
    await shows('Review', ['Task 3']);

    api.answer = accepted;
    retry();
    await settled(queryClient);
    expect(titles('In progress')).toEqual(['Task 4', 'Task 1']);
    expect(alerts()).toEqual([]);
  });

  it('sends two moves of a card one after another, the second with the version of the first answer', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();

    dragTo(cardLink(/Task 1/), region('In progress'));
    await shows('In progress', ['Task 3', 'Task 1']);
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    expect(titles('In progress')).toEqual(['Task 3']);
    await waitFor(() => {
      expect(api.moves).toHaveLength(1);
    });

    await answerNext();
    expect(titles('Done')).toEqual(['Task 1']);
    await answerNext();
    await settled(queryClient);
    expect(versions(api)).toEqual([3, 4]);
    expect(titles('Done')).toEqual(['Task 1']);
  });

  it.each(['a fresh board', 'a board whose last read has failed'])(
    'sends both moves of a card that goes to another column and straight back, on %s',
    async (name) => {
      const api = serve(accepted);
      const answerNext = holdMoves(api);
      const { queryClient } = await renderSignedIn();
      if (name !== 'a fresh board') {
        server.use(http.get(boardUrl, () => new HttpResponse(null, { status: 500 })));
        await act(() => queryClient.invalidateQueries());
      }

      // The last card: back at the end is where it stood before both.
      dragTo(cardLink(/Task 2/), region('Done'));
      await shows('Done', ['Task 2']);
      dragTo(cardLink(/Task 2/), region('To do'));
      await shows('To do', ['Task 1', 'Task 2']);
      await answerNext();
      await answerNext();
      await settled(queryClient);

      expect(versions(api)).toEqual([1, 2]);
      expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
      expect(titles('Done')).toEqual([]);
    },
  );

  it('does not override somebody who moved the card while its move waited', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 3/), region('Done'));
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 3', 'Task 1']);

    moveArrives(first, { columnId: reviewId });
    // The user still sees their own place, and the board knows better underneath.
    expect(titles('Done')).toEqual(['Task 3', 'Task 1']);
    api.current = board({
      TODO: [second],
      IN_PROGRESS: [third],
      REVIEW: [{ ...first, position: 'a5', version: 4 }],
    });
    await answerNext();
    await answerNext(conflict);
    await settled(queryClient);

    // The version the user saw, not the one of the event.
    expect(versions(api)).toEqual([1, 3]);
    expect(titles('Review')).toEqual(['Task 1']);
    expect(titles('Done')).toEqual(['Task 3']);
    expect(alerts()).toEqual([expect.stringContaining('Somebody else changed')]);
  });

  it('does not override somebody who took the card between two moves of this user', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('In progress'));
    await shows('In progress', ['Task 3', 'Task 1']);
    // The echo, and after it somebody else: the first answer is still on its way.
    moveArrives(first, { columnId: progressId });
    moveArrives(first, { columnId: reviewId, version: 5 });
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);

    await answerNext();
    await answerNext(conflict);
    await settled(queryClient);
    expect(versions(api)).toEqual([3, 4]);
    expect(titles('Review')).toEqual(['Task 1']);
  });

  it('keeps what others did to other cards when a move goes back', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);

    moveArrives(third, { columnId: reviewId });
    await shows('Review', ['Task 3']);
    expect(titles('Done')).toEqual(['Task 1']);
    server.use(http.get(boardUrl, () => new Promise<never>(() => undefined)));
    await answerNext(noAnswer);

    await shows('To do', ['Task 1', 'Task 2']);
    expect(titles('Review')).toEqual(['Task 3']);
  });

  it('starts the next move without waiting for the board to be read', async () => {
    const api = serve(accepted);
    await renderSignedIn();
    server.use(http.get(boardUrl, () => new Promise<never>(() => undefined)));

    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));

    await waitFor(() => {
      expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-2']);
    });
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('WEB-2 moved to Done, place 2 of 2');
    });
  });

  it('drops the later moves of a card whose move failed, and Retry sends the last place', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('In progress'));
    await shows('In progress', ['Task 3', 'Task 1']);
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Review'));
    await shows('Review', ['Task 2']);

    await answerNext(unavailable);
    // At once, not when the turn of the second move would come.
    expect(titles('To do')).toEqual(['Task 1']);
    expect(titles('Review')).toEqual(['Task 2']);
    expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-1')]);
    await answerNext();
    await settled(queryClient);
    expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-2']);

    retry();
    await answerNext();
    await settled(queryClient);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(titles('Review')).toEqual(['Task 2']);
    expect(versions(api)).toEqual([3, 1, 3]);
  });

  it('blames nobody else when the card it was dropped beside went back', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    dragTo(cardLink(/Task 2/), cardLink(/Task 1/));
    await waitFor(() => {
      expect(titles('Done')).toHaveLength(2);
    });

    await answerNext(unavailable);
    expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
    expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-1, WEB-2')]);
    expect(alerts()[0]).not.toContain('Somebody else');

    retry();
    await answerNext();
    await answerNext();
    await settled(queryClient);
    expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-1', 'WEB-2']);
    expect(titles('Done')).toHaveLength(2);
    expect(alerts()).toEqual([]);
  });

  it('fails at once offline, keeps Retry for both cards and sends nothing by itself', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderSignedIn();
    act(() => {
      onlineManager.setOnline(false);
    });
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Review'));

    await waitFor(() => {
      expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-1, WEB-2')]);
    });
    expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
    act(() => {
      onlineManager.setOnline(true);
    });
    await settled(queryClient);
    expect(api.moves).toEqual([]);

    retry();
    await settled(queryClient);
    expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-2']);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(titles('Review')).toEqual(['Task 2']);
  });

  it('shows a conflict and a failure side by side, so that neither hides the other', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Review'));
    await answerNext(noAnswer);
    await answerNext(conflict);

    expect(alerts()).toEqual([
      expect.stringContaining('Couldn’t move WEB-2'),
      expect.stringContaining('Couldn’t move WEB-1'),
    ]);
    const [notice, failure] = screen.getAllByRole('alert');
    fireEvent.click(within(notice!).getByRole('button', { name: 'Close' }));
    expect(screen.getAllByRole('alert')).toEqual([failure]);
  });

  it('offers no Retry once the card has left the board', async () => {
    const api = serve((sent, server) => {
      server.current = board({ TODO: [second] });
      return unavailable(sent, server);
    });
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');
    await settled(queryClient);

    expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-1')]);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(api.moves).toHaveLength(1);
  });

  it('takes the message away when the board shows that the unanswered move was saved', async () => {
    const api = serve(lostAnswer);
    const { queryClient } = await renderSignedIn();
    const read = holdAnswer(() => HttpResponse.json(api.current));
    server.use(http.get(boardUrl, read.handler));

    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');
    await shows('To do', ['Task 1', 'Task 2']);
    read.answer();
    await settled(queryClient);

    expect(titles('Done')).toEqual(['Task 1']);
    expect(alerts()).toEqual([]);
    expect(screen.getByRole('status')).toHaveTextContent('WEB-1 moved to Done, place 1 of 1');
    expect(api.moves).toHaveLength(1);
  });

  it('takes a new drop of a card that went back while it was in the hand', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('In progress'));
    await shows('In progress', ['Task 3', 'Task 1']);

    drag('dragstart', cardLink(/Task 1/));
    await answerNext(unavailable);
    await shows('To do', ['Task 1', 'Task 2']);
    drag('dragenter', region('Done'));
    drag('drop', region('Done'));

    // Nobody else has touched it.
    await shows('Done', ['Task 1']);
    expect(alerts()).toEqual([]);
    await answerNext();
    await settled(queryClient);
    expect(versions(api)).toEqual([3, 3]);
  });

  it('takes a new order of a card whose own move was answered while it was in the hand', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('To do'));
    await shows('To do', ['Task 2', 'Task 1']);

    drag('dragstart', cardLink(/Task 1/));
    await answerNext();
    // jsdom has no layout: the pointer is on the upper half of the card.
    vi.spyOn(cardLink(/Task 2/), 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    drag('dragenter', cardLink(/Task 2/));
    drag('drop', cardLink(/Task 2/));

    await answerNext();
    await settled(queryClient);
    expect(alerts()).toEqual([]);
    expect(versions(api)).toEqual([3, 4]);
  });

  it('sends nothing after sign-out while a move waits', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await waitFor(() => {
      expect(api.moves).toHaveLength(1);
    });

    await act(() => leaveFromAnotherTab());
    await answerNext(unavailable);
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(api.moves).toHaveLength(1);
    expect(alerts()).toEqual([]);
    // Neither is the move of the session that ended shown to anybody.
    expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
  });

  it('gives up the whole queue when the user may not change the board', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));

    await answerNext(refusal(403, 'task.write_forbidden'));
    await settled(queryClient);
    expect(api.moves).toHaveLength(1);
    expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
    expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-1, WEB-2')]);
    expect(alerts()[0]).toContain('cannot create or edit tasks');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('goes on with the other cards when one task is gone', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));

    await answerNext(refusal(404, 'task.not_found'));
    await answerNext();
    expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-2']);
    expect(titles('Done')).toEqual(['Task 2']);
  });

  it.each([
    [403, 'a failure', unavailable],
    [404, 'a success', accepted],
  ])(
    'drops the queue when a read of the board is refused with %i, and says nothing of %s later',
    async (status, _name, late) => {
      const api = serve(accepted);
      const answerNext = holdMoves(api);
      const { queryClient } = await renderSignedIn();
      dragTo(cardLink(/Task 1/), region('Done'));
      dragTo(cardLink(/Task 2/), region('Done'));
      await shows('Done', ['Task 1', 'Task 2']);

      server.use(
        http.get(boardUrl, () => HttpResponse.json({ code: 'x', message: 'x' }, { status }), {
          once: true,
        }),
      );
      await act(() => queryClient.invalidateQueries());
      // The right comes back before the first move is answered.
      await act(() => queryClient.invalidateQueries());
      await shows('To do', ['Task 1', 'Task 2']);
      // Only a read asked from now on may show more: this one is not answered.
      server.use(http.get(boardUrl, () => new Promise<never>(() => undefined)));
      await answerNext(late);

      expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
      expect(sentKeys(api)).toEqual(['WEB-1']);
      expect(alerts()).toEqual([]);
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    },
  );

  it('sends what waits to its own board while the board of another project is open', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const appTask = task(7);
    const appMoves: MoveTaskRequest[] = [];
    let app = board({ TODO: [appTask] });
    server.use(
      http.get('/api/workspaces/alpha-team/projects/APP/board', () => HttpResponse.json(app)),
      http.post<{ taskKey: string }, MoveTaskRequest>(
        '/api/workspaces/alpha-team/projects/APP/tasks/:taskKey/move',
        async ({ request }) => {
          appMoves.push(await request.json());
          const after = { ...appTask, version: 2 };
          app = board({ REVIEW: [after] });
          return HttpResponse.json({ ...after, column: { id: reviewId } });
        },
      ),
    );
    const view = renderWithApi(<LiveProject projectKey="APP" />);
    await screen.findByRole('link', { name: /Task 7/ });
    view.rerender(<LiveProject projectKey="WEB" />);
    await screen.findByRole('link', { name: /Task 1/ });
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await shows('Done', ['Task 1', 'Task 2']);

    view.rerender(<LiveProject projectKey="APP" />);
    await screen.findByRole('link', { name: /Task 7/ });
    const showsOnlyApp = (column: string, said: string) => {
      expect(screen.getAllByRole('link')).toHaveLength(1);
      expect(titles(column)).toEqual(['Task 7']);
      expect(screen.getByRole('status').textContent).toBe(said);
      expect(alerts()).toEqual([]);
    };
    showsOnlyApp('To do', '');
    // The moves of this board do not wait for those of the other one.
    dragTo(cardLink(/Task 7/), region('Review'));
    const said = 'WEB-7 moved to Review, place 1 of 1';
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(said);
    });
    expect(appMoves).toHaveLength(1);
    expect(sentKeys(api)).toEqual(['WEB-1']);

    await answerNext();
    showsOnlyApp('Review', said);
    await answerNext();
    await settled(view.queryClient);
    showsOnlyApp('Review', said);
    expect(api.moves.map(({ taskKey, body }) => [taskKey, body.toColumnId])).toEqual([
      ['WEB-1', doneId],
      ['WEB-2', doneId],
    ]);
    expect(appMoves).toHaveLength(1);

    view.rerender(<LiveProject projectKey="WEB" />);
    await shows('Done', ['Task 1', 'Task 2']);
  });

  it('still shows a move on its way when the board is opened again', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const view = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await shows('Done', ['Task 1', 'Task 2']);

    view.rerender(<LiveEvents />);
    view.rerender(
      <>
        <LiveEvents />
        <LiveBoard />
      </>,
    );
    expect(titles('Done')).toEqual(['Task 1', 'Task 2']);
    await answerNext();
    await answerNext();
    await settled(view.queryClient);
    expect(titles('Done')).toEqual(['Task 1', 'Task 2']);
    expect(api.moves).toHaveLength(2);
  });

  it('refuses a drop made offline while another move is on its way', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await waitFor(() => {
      expect(api.moves).toHaveLength(1);
    });
    act(() => {
      onlineManager.setOnline(false);
    });
    dragTo(cardLink(/Task 2/), region('Review'));
    await waitFor(() => {
      expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-2')]);
    });
    expect(titles('To do')).toEqual(['Task 2']);

    act(() => {
      onlineManager.setOnline(true);
    });
    await answerNext();
    await settled(queryClient);
    expect(sentKeys(api)).toEqual(['WEB-1']);

    retry();
    await answerNext();
    await settled(queryClient);
    expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-2']);
    expect(titles('Review')).toEqual(['Task 2']);
  });

  it.each([
    ['is saved', accepted, [3, 4]],
    ['fails too', unavailable, [3, 3]],
  ])(
    'keeps the last place, chosen offline, when the earlier move of the card %s',
    async (_name, earlier, sent) => {
      const api = serve(accepted);
      const answerNext = holdMoves(api);
      const { queryClient } = await renderSignedIn();
      dragTo(cardLink(/Task 1/), region('Done'));
      await shows('Done', ['Task 1']);
      act(() => {
        onlineManager.setOnline(false);
      });
      dragTo(cardLink(/Task 1/), region('Review'));
      await screen.findByRole('alert');
      act(() => {
        onlineManager.setOnline(true);
      });
      await answerNext(earlier);
      await settled(queryClient);

      retry();
      await answerNext();
      await settled(queryClient);
      expect(titles('Review')).toEqual(['Task 1']);
      expect(versions(api)).toEqual(sent);
      expect(alerts()).toEqual([]);
    },
  );

  it('does not take an old answer of its own for the place somebody else has chosen since', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderSignedIn();
    // Down and up again: the last answer puts the card first.
    dragTo(cardLink(/Task 1/), region('To do'));
    await settled(queryClient);
    const own = api.current.columns[0]!.tasks[1]!;
    const todoId = api.current.columns[0]!.id;
    const place = (position: string, version: number) => {
      moveArrives(first, { columnId: todoId, position, version });
    };
    place('a0', 5);
    await shows('To do', ['Task 1', 'Task 2']);

    drag('dragstart', cardLink(/Task 1/));
    place(own.position, 6);
    await shows('To do', ['Task 2', 'Task 1']);
    vi.spyOn(cardLink(/Task 2/), 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    drag('dragenter', cardLink(/Task 2/));
    drag('drop', cardLink(/Task 2/));

    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');
    expect(api.moves).toHaveLength(1);
  });

  it('does not override on Retry somebody who has moved the card since', async () => {
    const api = serve(unavailable);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await waitFor(() => {
      expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-1, WEB-2')]);
    });
    await settled(queryClient);
    const taken = { ...first, position: 'a5', version: 4 };
    api.current = board({ TODO: [second], IN_PROGRESS: [third], REVIEW: [taken] });
    moveArrives(first, { columnId: reviewId });
    await shows('Review', ['Task 1']);

    api.answer = accepted;
    retry();
    await settled(queryClient);
    // The other card is sent.
    expect(sentKeys(api)).toEqual(['WEB-1', 'WEB-2', 'WEB-2']);
    expect(titles('Review')).toEqual(['Task 1']);
    expect(alerts()).toEqual([expect.stringMatching(/Couldn’t move WEB-1.*Somebody else changed/)]);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('does not override on Retry somebody who has reordered the card in its column', async () => {
    const api = serve(unavailable);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');
    await settled(queryClient);
    api.current = board({
      TODO: [second, { ...first, position: 'a5', version: 4 }],
      IN_PROGRESS: [third],
    });
    await act(() => queryClient.invalidateQueries());
    await shows('To do', ['Task 2', 'Task 1']);

    retry();
    await settled(queryClient);
    expect(api.moves).toHaveLength(1);
    expect(alerts()).toEqual([expect.stringContaining('Somebody else changed')]);
  });

  it('sends the move again on Retry when only the title has changed since', async () => {
    const api = serve(unavailable);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');
    await settled(queryClient);
    api.current = board({
      TODO: [{ ...first, title: 'Task 1 renamed', version: 4 }, second],
      IN_PROGRESS: [third],
    });
    await act(() => queryClient.invalidateQueries());
    await screen.findByRole('link', { name: /renamed/ });

    api.answer = accepted;
    retry();
    await settled(queryClient);
    expect(versions(api)).toEqual([3, 4]);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(alerts()).toEqual([]);
  });

  it('goes on to the last place on Retry when the move before it was saved without an answer', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    dragTo(cardLink(/Task 1/), region('Review'));
    await shows('Review', ['Task 1']);
    await answerNext(lostAnswer);
    await settled(queryClient);
    // Where this user has put it, and not where they want it.
    expect(titles('Done')).toEqual(['Task 1']);
    expect(alerts()).toHaveLength(1);

    retry();
    await answerNext();
    await settled(queryClient);
    expect(versions(api)).toEqual([3, 4]);
    expect(titles('Review')).toEqual(['Task 1']);
    expect(alerts()).toEqual([]);
  });

  it.each([
    ['no answer', noAnswer],
    ['a gateway that gave up', refusal(504, 'gateway')],
  ])('blames nobody for a 409 that its own move may have caused after %s', async (_name, lost) => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderSignedIn();
    server.use(http.get(boardUrl, () => new Promise<never>(() => undefined)));
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    await answerNext(lost);
    await shows('To do', ['Task 1', 'Task 2']);
    dragTo(cardLink(/Task 1/), region('Review'));
    dragTo(cardLink(/Task 2/), region('Review'));
    await answerNext(conflict);

    expect(alerts()).toEqual([
      expect.stringMatching(/Couldn’t move WEB-1.*The card has changed meanwhile/),
    ]);
    expect(alerts()[0]).not.toContain('Somebody else');
    // Of another card there is no such move.
    await answerNext(conflict);
    expect(alerts()[0]).toContain('Somebody else');
  });

  it('fails a waiting move at its turn when the connection was lost after the drop', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await shows('Done', ['Task 1', 'Task 2']);
    act(() => {
      onlineManager.setOnline(false);
    });
    await answerNext();
    // It does not wait for the connection.
    await answerNext(noAnswer);
    expect(queryClient.isMutating()).toBe(0);
    expect(alerts()).toEqual([expect.stringContaining('Couldn’t move WEB-2')]);
  });

  it('takes a new order of a card whose own move is echoed while it was in the hand', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('To do'));
    await shows('To do', ['Task 2', 'Task 1']);

    drag('dragstart', cardLink(/Task 1/));
    moveArrives(first, { columnId: start.columns[0]!.id });
    // Nothing on the screen shows it: the card stands there already.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    vi.spyOn(cardLink(/Task 2/), 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    drag('dragenter', cardLink(/Task 2/));
    drag('drop', cardLink(/Task 2/));
    await shows('To do', ['Task 1', 'Task 2']);
    expect(alerts()).toEqual([]);
    await answerNext();
    await answerNext();
    await settled(queryClient);
    expect(versions(api)).toEqual([3, 4]);
  });

  it('does not take for its own a place where somebody else has put the card later', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    dragTo(cardLink(/Task 1/), region('Review'));
    await answerNext(noAnswer);
    await settled(queryClient);
    expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
    // Two changes: one move cannot have made them.
    api.current = board({
      TODO: [second],
      IN_PROGRESS: [third],
      DONE: [{ ...first, position: 'a5', version: 5 }],
    });
    await act(() => queryClient.invalidateQueries());
    await shows('Done', ['Task 1']);

    retry();
    await settled(queryClient);
    expect(api.moves).toHaveLength(1);
    expect(titles('Done')).toEqual(['Task 1']);
    expect(alerts()).toEqual([expect.stringContaining('meanwhile')]);
  });

  it('keeps the conflict of the last drop when the earlier move of the card fails', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    drag('dragstart', cardLink(/Task 1/));
    drag('dragenter', cardLink(/Task 3/));
    drag('dragover', cardLink(/Task 3/));
    await waitFor(() => {
      expect(document.querySelector('[data-drop-edge]')).toBeInTheDocument();
    });
    moveArrives(third, { columnId: reviewId });
    await shows('Review', ['Task 3']);
    // Beside the card that has just left.
    drag('drop', region('In progress'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Somebody else changed');

    await answerNext(unavailable);
    expect(alerts()).toEqual([expect.stringContaining('Somebody else changed')]);
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('writes its answer to the board that outlives the move', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await shows('Done', ['Task 1']);
    // No read tells it.
    server.use(http.get(boardUrl, () => new Promise<never>(() => undefined)));
    await answerNext();
    // As it is some minutes after the last move.
    await act(async () => {
      queryClient.getMutationCache().clear();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(titles('Done')).toEqual(['Task 1']);
  });

  it('gives the focus to the first card on Retry, and keeps it there when the card moves', async () => {
    const api = serve(unavailable);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await waitFor(() => {
      expect(alerts()).toEqual([expect.stringContaining('WEB-1, WEB-2')]);
    });
    await settled(queryClient);
    api.answer = accepted;
    screen.getByRole('button', { name: 'Retry' }).focus();
    retry();
    expect(cardLink(/Task 1/)).toHaveFocus();
    await settled(queryClient);
    expect(titles('Done')).toEqual(['Task 1', 'Task 2']);
    expect(cardLink(/Task 1/)).toHaveFocus();
  });

  it('gives the focus to a card that is still on the board, and takes it from nothing else', async () => {
    const api = serve(unavailable);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    dragTo(cardLink(/Task 2/), region('Done'));
    await waitFor(() => {
      expect(alerts()).toEqual([expect.stringContaining('WEB-1, WEB-2')]);
    });
    api.current = board({ TODO: [second], IN_PROGRESS: [third] });
    await act(() => queryClient.invalidateQueries());
    await shows('To do', ['Task 2']);
    screen.getByRole('button', { name: 'Retry' }).focus();
    retry();
    expect(cardLink(/Task 2/)).toHaveFocus();
    await screen.findByRole('button', { name: 'Retry' });
    cardLink(/Task 3/).focus();
    retry();
    expect(cardLink(/Task 3/)).toHaveFocus();
  });

  it('keeps the focus on Retry while it stays: offline it fails at once', async () => {
    serve(unavailable);
    const { queryClient } = await renderSignedIn();
    dragTo(cardLink(/Task 1/), region('Done'));
    await screen.findByRole('alert');
    await settled(queryClient);
    act(() => {
      onlineManager.setOnline(false);
    });
    const button = screen.getByRole('button', { name: 'Retry' });
    button.focus();
    retry();
    expect(button).toHaveFocus();
    expect(button).toBeInTheDocument();

    // A later change does not bring the focus to the card.
    button.blur();
    moveArrives(third, {});
    await shows('Done', ['Task 3']);
    expect(document.body).toHaveFocus();
  });

  describe('a failure after the board was left', () => {
    /** The app around the page: the toasts stay when the page goes. */
    const App = ({ page }: { page?: string }) => (
      <>
        <LiveEvents />
        <Toaster />
        {page ? <LiveProject projectKey={page} /> : null}
      </>
    );
    const toasts = () =>
      [...document.querySelectorAll('[data-slot="toast"]')].map((shown) => shown.textContent);

    async function leaveWithMoves(next?: string) {
      startTestSession();
      const api = serve(accepted);
      const answerNext = holdMoves(api);
      server.use(
        http.get('/api/workspaces/alpha-team/projects/APP/board', () =>
          HttpResponse.json(board({ TODO: [task(7)] })),
        ),
      );
      const view = renderWithApi(<App page="APP" />);
      await screen.findByRole('link', { name: /Task 7/ });
      view.rerender(<App page="WEB" />);
      await screen.findByRole('link', { name: /Task 1/ });
      dragTo(cardLink(/Task 1/), region('Done'));
      await shows('Done', ['Task 1']);
      view.rerender(<App page={next} />);
      return { api, answerNext, view };
    }

    it.each([
      ['a server error', unavailable, 'WEB-1 was not moved'],
      ['a conflict', conflict, 'WEB-1 was not moved'],
      // Nobody knows then.
      ['no answer', noAnswer, 'Couldn’t move WEB-1No answer from the server'],
    ])('names the card in a toast after %s', async (_name, answer, text) => {
      const { answerNext } = await leaveWithMoves();
      expect(toasts()).toEqual([]);
      await answerNext(answer);
      expect(toasts()).toEqual([expect.stringContaining(text)]);
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });

    it('tells it on another board, and keeps Retry for its own', async () => {
      const { api, answerNext, view } = await leaveWithMoves('APP');
      await answerNext(unavailable);
      expect(toasts()).toEqual([expect.stringContaining('WEB-1 was not moved')]);
      expect(alerts()).toEqual([]);

      view.rerender(<App page="WEB" />);
      retry();
      await answerNext();
      await settled(view.queryClient);
      expect(titles('Done')).toEqual(['Task 1']);
      expect(api.moves).toHaveLength(2);
    });

    it('tells it on the board opened again too: its message is gone', async () => {
      const { answerNext, view } = await leaveWithMoves();
      view.rerender(<App page="WEB" />);
      await shows('Done', ['Task 1']);
      await answerNext(unavailable);
      await shows('To do', ['Task 1', 'Task 2']);
      expect(toasts()).toEqual([expect.stringContaining('WEB-1 was not moved')]);
    });

    it('shows no toast while its message is on the screen, or when the move is saved', async () => {
      const { answerNext, view } = await leaveWithMoves();
      await answerNext();
      view.rerender(<App page="WEB" />);
      await shows('Done', ['Task 1']);
      dragTo(cardLink(/Task 2/), region('Done'));
      await answerNext(unavailable);
      expect(alerts()).toHaveLength(1);
      expect(toasts()).toEqual([]);
    });

    it.each([
      ['lost access to the project', refusal(404, 'project.not_found')],
      ['a lost right', refusal(403, 'task.write_forbidden')],
    ])('says nothing after %s', async (_name, answer) => {
      const { answerNext } = await leaveWithMoves();
      await answerNext(answer);
      expect(toasts()).toEqual([]);
    });

    it('says nothing after sign-out', async () => {
      const { answerNext } = await leaveWithMoves();
      await act(() => leaveFromAnotherTab());
      await answerNext(unavailable);
      expect(toasts()).toEqual([]);
    });
  });

  it('names the reason in Russian', async () => {
    serve(conflict);
    renderWithApi(<LiveBoard />, { locale: 'ru' });
    await screen.findByRole('link', { name: /Task 1/ });
    dragTo(cardLink(/Task 1/), region('Готово'));
    expect(await screen.findByRole('alert')).toHaveTextContent('изменил кто-то другой');
  });
});

describe('moving a card from its menu (UL-203)', () => {
  fakeSocket();

  const todoId = start.columns[0]?.id;
  const menuButton = (key: string) => screen.getByRole('button', { name: `Move ${key} to…` });
  const menuItem = (name: string) => screen.getByRole('menuitem', { name });
  const isDisabled = (name: string) => menuItem(name).getAttribute('aria-disabled') === 'true';

  /** Opens the menu of the card and the places of one column. */
  async function openPlaces(user: ReturnType<typeof userEvent.setup>, key: string, name: string) {
    await user.click(menuButton(key));
    await user.click(menuItem(name));
    await screen.findByRole('menuitem', { name: 'To the top' });
  }

  async function choose(key: string, name: string, place: 'To the top' | 'To the bottom') {
    const user = userEvent.setup();
    await openPlaces(user, key, name);
    fireEvent.click(menuItem(place));
  }

  const bodies = (api: ReturnType<typeof serve>) => api.moves.map(({ body }) => body);

  it('sends the same request as a drop at the end of the column', async () => {
    const api = serve(accepted);
    await renderLive();

    await choose('WEB-1', 'In progress', 'To the bottom');

    await waitFor(() => {
      expect(titles('In progress')).toEqual(['Task 3', 'Task 1']);
    });
    expect(api.moves).toEqual([
      {
        taskKey: 'WEB-1',
        body: { toColumnId: progressId, beforeId: third.id, afterId: null, version: 3 },
      },
    ]);
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        'WEB-1 moved to In progress, place 2 of 2',
      );
    });
  });

  it.each([
    ['puts the card above the first one', 'WEB-1', 'In progress', progressId, third.id],
    ['reorders the card inside its own column', 'WEB-2', 'To do', todoId, first.id],
    ['sends no neighbour for an empty column', 'WEB-1', 'Done', doneId, null],
  ])('for "To the top" %s', async (_name, key, name, toColumnId, afterId) => {
    const api = serve(accepted);
    await renderLive();

    await choose(key, name, 'To the top');

    await waitFor(() => {
      expect(bodies(api)).toMatchObject([{ toColumnId, beforeId: null, afterId }]);
    });
  });

  it('disables the place the card already has', async () => {
    serve(accepted);
    await renderLive();
    const user = userEvent.setup();

    await openPlaces(user, 'WEB-1', 'To do');
    expect([isDisabled('To the top'), isDisabled('To the bottom')]).toEqual([true, false]);
    await user.keyboard('{Escape}{Escape}');
    await openPlaces(user, 'WEB-2', 'To do');
    expect([isDisabled('To the top'), isDisabled('To the bottom')]).toEqual([false, true]);
    await user.keyboard('{Escape}{Escape}');
    // The only card of its column.
    await openPlaces(user, 'WEB-3', 'In progress');
    expect([isDisabled('To the top'), isDisabled('To the bottom')]).toEqual([true, true]);
  });

  it('works from the keyboard alone and leaves the focus on the menu button of the card', async () => {
    const api = serve(accepted);
    await renderLive();
    const user = userEvent.setup();
    const button = menuButton('WEB-1');
    while (document.activeElement !== button) await user.tab();

    // Into the menu, on its first column; down to the second; into its places, on the first.
    await user.keyboard('{Enter}');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(menuItem('To the top')).toHaveFocus();
    });
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(titles('In progress')).toEqual(['Task 1', 'Task 3']);
    });
    await waitFor(() => {
      expect(menuButton('WEB-1')).toHaveFocus();
    });
    expect(menuButton('WEB-1')).not.toBe(button);
    expect(region('In progress')).toContainElement(menuButton('WEB-1'));
    expect(api.moves).toHaveLength(1);
  });

  it('is neither part of the link nor of what is dragged', async () => {
    serve(accepted);
    await renderLive();
    const clicked = vi.fn();
    cardLink(/Task 1/).addEventListener('click', clicked);

    await userEvent.setup().click(menuButton('WEB-1'));

    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(clicked).not.toHaveBeenCalled();
    const button = document.querySelector('button[data-move-menu]');
    expect(button?.closest('a, [draggable="true"]')).toBeNull();
  });

  it('offers no menu for a card without a version (an older api)', () => {
    const old = { ...second, version: undefined as unknown as number };
    renderWithApi(<Board data={board({ TODO: [first, old] })} />);

    expect(menuButton('WEB-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Move WEB-2 to…' })).not.toBeInTheDocument();
  });

  it('shows the failure of a menu move with Retry, which sends it again', async () => {
    const api = serve(refusal(503, 'server.internal'));
    await renderLive();

    await choose('WEB-1', 'Done', 'To the bottom');

    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
    expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
    expect(menuButton('WEB-1')).toHaveFocus();
    api.answer = accepted;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(titles('Done')).toEqual(['Task 1']);
    });
  });

  it('takes the neighbours from the board with the moves still on their way', async () => {
    const api = serve(accepted);
    const answerNext = holdMoves(api);
    await renderLive();

    await choose('WEB-1', 'In progress', 'To the top');
    await waitFor(() => {
      expect(titles('In progress')).toEqual(['Task 1', 'Task 3']);
    });
    await choose('WEB-2', 'In progress', 'To the top');
    await answerNext();
    await answerNext();

    expect(bodies(api)[1]).toMatchObject({ beforeId: null, afterId: first.id });
  });

  it('builds the move at the choice from the board as live events have left it', async () => {
    const api = serve(accepted);
    await renderSignedIn();
    const user = userEvent.setup();
    await openPlaces(user, 'WEB-1', 'In progress');

    moveArrives(first, { columnId: todoId });
    moveArrives(second, { columnId: progressId, position: 'a9' });
    await waitFor(() => {
      expect(menuButtonsIn('In progress')).toHaveLength(2);
    });
    fireEvent.click(menuItem('To the bottom'));

    await waitFor(() => {
      expect(bodies(api)).toEqual([
        { toColumnId: progressId, beforeId: second.id, afterId: null, version: 4 },
      ]);
    });
  });

  /** Also behind an open menu, which hides the page from queries by role. */
  const menuButtonsIn = (name: string) =>
    screen.getByRole('region', { name, hidden: true }).querySelectorAll('button[data-move-menu]');

  it('closes without a move when a live event takes the card away, and keeps the focus on it', async () => {
    const api = serve(accepted);
    await renderSignedIn();
    await openPlaces(userEvent.setup(), 'WEB-1', 'In progress');

    moveArrives(first, {});

    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(menuButton('WEB-1')).toHaveFocus();
    });
    expect(region('Done')).toContainElement(menuButton('WEB-1'));
    expect(api.moves).toEqual([]);
  });

  describe('on a touch screen', () => {
    const isOpen = () => screen.queryByRole('menu') !== null;

    it.each(['touch', 'pen'])('opens on the %s tap, not when it lands', async (pointerType) => {
      serve(accepted);
      await renderLive();
      const button = menuButton('WEB-1');

      fireEvent.pointerDown(button, { pointerType });
      expect(isOpen()).toBe(false);
      fireEvent.pointerUp(button, { pointerType });
      fireEvent.click(button);
      expect(isOpen()).toBe(true);
    });

    // In a browser an open menu keeps the pointer off the page; a pen press that does reach the
    // button closes the menu when it lands, and the click must not open it again.
    it.each(['touch', 'pen'])('closes at the next %s tap', async (pointerType) => {
      serve(accepted);
      await renderLive();
      const button = menuButton('WEB-1');
      const tap = () => {
        fireEvent.pointerDown(button, { pointerType });
        fireEvent.pointerUp(button, { pointerType });
        fireEvent.click(button);
      };

      tap();
      // Radix starts to listen for presses outside a moment after it opens.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      tap();

      await waitFor(() => {
        expect(isOpen()).toBe(false);
      });
    });

    it('opens nothing for a swipe, which ends without a click', async () => {
      serve(accepted);
      await renderLive();
      const button = menuButton('WEB-1');

      fireEvent.pointerDown(button, { pointerType: 'touch' });
      fireEvent.pointerCancel(button, { pointerType: 'touch' });

      expect(isOpen()).toBe(false);
    });

    it('opens a submenu at a tap only', async () => {
      serve(accepted);
      await renderLive();
      const user = userEvent.setup({ pointerEventsCheck: 0 });
      await user.pointer({ keys: '[TouchA]', target: menuButton('WEB-1') });
      const column = menuItem('In progress');

      fireEvent.pointerDown(column, { pointerType: 'touch' });
      fireEvent.pointerMove(column, { pointerType: 'touch' });
      fireEvent.pointerCancel(column, { pointerType: 'touch' });
      expect(screen.queryByRole('menuitem', { name: 'To the top' })).not.toBeInTheDocument();

      await user.pointer({ keys: '[TouchA]', target: column });
      expect(await screen.findByRole('menuitem', { name: 'To the top' })).toBeInTheDocument();
    });
  });

  describe('a card sent off the screen', () => {
    const scrolled = vi.mocked(Element.prototype.scrollIntoView);

    /** The column the card was in at each call. */
    let columns: (string | null | undefined)[] = [];

    beforeEach(() => {
      columns = [];
      scrolled.mockReset();
      scrolled.mockImplementation(function (this: Element) {
        columns.push(this.closest('section')?.querySelector('h2')?.textContent);
      });
    });

    afterEach(() => {
      fireEvent(window, new MouseEvent('dragend'));
      onlineManager.setOnline(true);
    });

    it('is brought into view after the person’s own menu move, once', async () => {
      serve(accepted);
      const { queryClient } = await renderSignedIn();

      await choose('WEB-1', 'Done', 'To the bottom');
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 1']);
      });
      await waitFor(() => {
        expect(queryClient.isMutating() + queryClient.isFetching()).toBe(0);
      });
      moveArrives({ ...first, version: 4 }, { columnId: progressId });
      await waitFor(() => {
        expect(titles('In progress')).toContain('Task 1');
      });

      expect(scrolled.mock.calls).toEqual([[{ block: 'nearest', inline: 'nearest' }]]);
      expect(scrolled.mock.contexts[0]).toHaveAttribute('data-task-id', first.id);
      // Not before the card was there.
      expect(columns).toEqual(['Done']);
    });

    it.each([
      ['with the focus still on it', false, ['Done', 'To do']],
      ['but not once the focus has gone elsewhere', true, ['Done']],
    ])('is brought back into view after a refusal, %s', async (_name, leaves, seen) => {
      const api = serve(refusal(503, 'server.internal'));
      const answerNext = holdMoves(api, api.answer);
      await renderSignedIn();

      await choose('WEB-1', 'Done', 'To the bottom');
      await waitFor(() => {
        expect(columns).toEqual(['Done']);
      });
      if (leaves) {
        act(() => {
          cardLink(/Task 2/).focus();
        });
      }
      await answerNext();

      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
      expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
      expect(columns).toEqual(seen);
    });

    it('is not brought back while the person drags it', async () => {
      const api = serve(refusal(503, 'server.internal'));
      const answerNext = holdMoves(api, api.answer);
      await renderSignedIn();
      await choose('WEB-1', 'Done', 'To the bottom');
      await waitFor(() => {
        expect(columns).toEqual(['Done']);
      });

      drag('dragstart', cardLink(/Task 1/));
      // The library tells the board about the drag in the next frame.
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      await answerNext();

      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
      expect(columns).toEqual(['Done']);
    });

    it('is not brought back for a refused drag after its menu move', async () => {
      const api = serve(accepted);
      const { queryClient } = await renderSignedIn();
      await choose('WEB-1', 'Done', 'To the bottom');
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 1']);
      });
      await waitFor(() => {
        expect(queryClient.isMutating() + queryClient.isFetching()).toBe(0);
      });
      api.answer = refusal(503, 'server.internal');

      act(() => {
        cardLink(/Task 1/).focus();
      });
      dragTo(cardLink(/Task 1/), region('In progress'));

      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 1']);
      });
      expect(columns).toEqual(['Done']);
    });

    it('is shown again by the Retry of its refused menu move', async () => {
      const api = serve(refusal(503, 'server.internal'));
      await renderSignedIn();
      await choose('WEB-1', 'Done', 'To the bottom');
      await screen.findByRole('alert');
      await waitFor(() => {
        expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
      });
      columns = [];
      const answerNext = holdMoves(api);

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      await waitFor(() => {
        expect(columns).toEqual(['Done']);
      });
      await answerNext();
      expect(columns).toEqual(['Done']);
    });

    it('is not shown by the Retry of a refused drag', async () => {
      const api = serve(accepted);
      const { queryClient } = await renderSignedIn();
      await choose('WEB-1', 'Done', 'To the bottom');
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 1']);
      });
      await waitFor(() => {
        expect(queryClient.isMutating() + queryClient.isFetching()).toBe(0);
      });
      api.answer = refusal(503, 'server.internal');
      dragTo(cardLink(/Task 1/), region('In progress'));
      await screen.findByRole('alert');
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 1']);
      });
      api.answer = accepted;

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      await waitFor(() => {
        expect(titles('In progress')).toEqual(['Task 3', 'Task 1']);
      });
      expect(columns).toEqual(['Done']);
    });

    it('is brought back only once the refused move is no longer waiting', async () => {
      const api = serve(refusal(503, 'server.internal'));
      const answerNext = holdMoves(api, api.answer);
      await renderSignedIn();
      await choose('WEB-1', 'Done', 'To the bottom');
      await waitFor(() => {
        expect(columns).toEqual(['Done']);
      });

      // The second move is refused at once, while the first still waits.
      onlineManager.setOnline(false);
      await choose('WEB-1', 'In progress', 'To the bottom');
      await screen.findByRole('alert');
      onlineManager.setOnline(true);
      await answerNext();

      await waitFor(() => {
        expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
      });
      expect(columns).toEqual(['Done', 'Done', 'To do']);
    });

    it('is not followed for a drag or a move of somebody else', async () => {
      serve(accepted);
      await renderSignedIn();

      moveArrives(third, {});
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 3']);
      });
      dragTo(cardLink(/Task 1/), region('In progress'));
      await waitFor(() => {
        expect(titles('In progress')).toEqual(['Task 1']);
      });

      expect(scrolled).not.toHaveBeenCalled();
    });

    it('forgets a menu move that was not sent', async () => {
      serve(accepted);
      await renderSignedIn();
      onlineManager.setOnline(false);

      await choose('WEB-1', 'Done', 'To the bottom');
      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t move WEB-1');
      moveArrives(first, {});
      await waitFor(() => {
        expect(titles('Done')).toEqual(['Task 1']);
      });

      expect(scrolled).not.toHaveBeenCalled();
    });
  });

  it('does not give the focus to a card that comes back later', async () => {
    const api = serve(accepted);
    const { queryClient } = await renderSignedIn();
    act(() => {
      cardLink(/Task 1/).focus();
    });
    api.current = board({ TODO: [second], IN_PROGRESS: [third] });
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(region('Project board')).toHaveFocus();
    });
    // The person clicks somewhere on the page.
    act(() => {
      region('Project board').blur();
    });

    api.current = start;
    await act(() => queryClient.invalidateQueries());

    await waitFor(() => {
      expect(titles('To do')).toEqual(['Task 1', 'Task 2']);
    });
    expect(document.body).toHaveFocus();
  });

  it.each(['its open menu', 'its link'])(
    'gives the focus to the board when a read takes away the card, from %s',
    async (from) => {
      const api = serve(accepted);
      const { queryClient } = await renderSignedIn();
      if (from === 'its link') {
        act(() => {
          cardLink(/Task 1/).focus();
        });
      } else {
        await openPlaces(userEvent.setup(), 'WEB-1', 'In progress');
      }

      api.current = board({ TODO: [second], IN_PROGRESS: [third] });
      await act(() => queryClient.invalidateQueries());

      await waitFor(() => {
        expect(screen.queryByRole('link', { name: /Task 1/ })).not.toBeInTheDocument();
      });
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(region('Project board')).toHaveFocus();
      expect(api.moves).toEqual([]);
    },
  );
});
