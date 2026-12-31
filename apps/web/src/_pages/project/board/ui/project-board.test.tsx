import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, delay, http } from 'msw';
import { io } from 'socket.io-client';
import userEvent from '@testing-library/user-event';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
// jsdom does not implement scrollIntoView; the board calls it after a move from a card's menu.
Element.prototype.scrollIntoView = vi.fn();

/**
 * The address is the real one of jsdom. What is stood in for is the Next router alone: it hears
 * `pushState`, `replaceState` with state of the caller's own and `popstate`, and only then does
 * `useSearchParams` answer the new query. `held` keeps the news back, as a slow render would.
 */
const router = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    held: false,
    heard() {
      if (!state.held) for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return state;
});

vi.mock('next/navigation', () => ({
  useSearchParams: () =>
    new URLSearchParams(
      useSyncExternalStore(
        (listener) => router.subscribe(listener),
        () => window.location.search,
      ),
    ),
}));

const PATH = '/workspaces/board-page/projects/WEB/board';
const nativePush = window.history.pushState.bind(window.history);
const nativeReplace = window.history.replaceState.bind(window.history);
const hearPop = () => {
  router.heard();
};
const replaced = vi.fn<typeof nativeReplace>();

beforeEach(() => {
  router.held = false;
  nativeReplace(null, '', PATH);
  replaced.mockClear();
  // As `app-router.js` of Next does: a call that carries the router's own `__NA` is its own.
  const patch =
    (native: typeof nativeReplace, seen?: typeof replaced): typeof nativeReplace =>
    (data, unused, address) => {
      seen?.(data, unused, address);
      native(data, unused, address);
      if (!(data as { __NA?: boolean } | null)?.__NA) router.heard();
    };
  window.history.pushState = patch(nativePush);
  window.history.replaceState = patch(nativeReplace, replaced);
  window.addEventListener('popstate', hearPop);
});

afterEach(() => {
  window.history.pushState = nativePush;
  window.history.replaceState = nativeReplace;
  window.removeEventListener('popstate', hearPop);
});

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

describe('board filters (UL-302)', () => {
  const ANN = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';
  const GONE = '0198e99f-5b4d-7b3f-b58f-0e675c876ec9';
  const ann = { id: ANN, name: 'Ann Lee' };

  const mine = { ...card(1, 'Mine urgent', 'a1'), priority: 'URGENT' as const, assignee: ann };
  const calm = { ...card(2, 'Mine calm', 'a2'), priority: 'LOW' as const, assignee: ann };
  const free = card(3, 'Nobody', 'a3');

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Serves the board that `next()` returns at each read. */
  function serve(next: () => BoardResponse) {
    server.use(
      http.get(url, () => HttpResponse.json(next())),
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/assignees`, () => HttpResponse.json([ann])),
    );
  }

  async function open(search = '', board = () => boardWith([[mine, calm, free], [], [], []])) {
    // The entry carries the router's own state, as in the app.
    nativeReplace({ __NA: true }, '', search ? `${PATH}?${search}` : PATH);
    serve(board);
    const view = renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);
    await screen.findByRole('region', { name: 'Project board' });
    return view;
  }

  const shown = () =>
    screen.queryAllByRole('link', { name: /WEB-/ }).map((link) => {
      return /WEB-\d+/.exec(link.textContent)?.[0];
    });
  const column = (name: string) => screen.getByRole('region', { name });
  /** The address as the browser has it. */
  const address = () =>
    decodeURIComponent(
      `${window.location.pathname}${window.location.search}${window.location.hash}`,
    );

  async function choose(user: ReturnType<typeof userEvent.setup>, field: RegExp, option: string) {
    await user.click(screen.getByRole('button', { name: field }));
    await user.click(await screen.findByRole('option', { name: option }));
  }

  async function togglePriority(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(screen.getByRole('button', { name: /^Priority:/ }));
    await user.click(await screen.findByRole('menuitemcheckbox', { name }));
    await user.keyboard('{Escape}');
  }

  it('reads the filters from the address on load and shows only what fits all of them', async () => {
    await open(`assignee=${ANN}&priority=URGENT`);
    expect(shown()).toEqual(['WEB-1']);
    expect(await screen.findByRole('button', { name: 'Assignee Ann Lee' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Priority: Urgent' })).toBeInTheDocument();
    expect(within(column('To do')).getByText('1 task')).toBeInTheDocument();
    expect(replaced).not.toHaveBeenCalled();
  });

  it('writes each choice into the address, with no history entry', async () => {
    const user = userEvent.setup();
    await open('tab=1');
    nativeReplace({ __NA: true }, '', `${PATH}?tab=1#top`);
    const entries = window.history.length;

    await choose(user, /^Assignee/, 'No assignee');
    expect(shown()).toEqual(['WEB-3']);
    expect(address()).toBe(`${PATH}?tab=1&assignee=none#top`);
    await choose(user, /^Due date/, 'No due date');
    await togglePriority(user, 'Medium');
    expect(address()).toBe(`${PATH}?tab=1&assignee=none&due=none&priority=MEDIUM#top`);
    expect(window.history.length).toBe(entries);
    // With state of the router's own in the call Next would not take the address in.
    expect(replaced.mock.calls.map(([data]) => data as unknown)).toEqual([null, null, null]);
  });

  it('keeps both choices when the second comes before the board has seen the first', async () => {
    const user = userEvent.setup();
    await open();
    router.held = true;
    await togglePriority(user, 'Low');
    await togglePriority(user, 'Urgent');
    await choose(user, /^Assignee/, 'Ann Lee');
    expect(address()).toBe(`${PATH}?priority=LOW,URGENT&assignee=${ANN}`);
    router.held = false;
    act(() => {
      router.heard();
    });
    expect(shown()).toEqual(['WEB-1', 'WEB-2']);
  });

  it('follows a link to the same board with other filters, and Back', async () => {
    await open(`assignee=${ANN}`);
    act(() => {
      window.history.pushState(null, '', `${PATH}?assignee=none`);
    });
    expect(shown()).toEqual(['WEB-3']);
    act(() => {
      window.history.back();
    });
    await waitFor(() => {
      expect(shown()).toEqual(['WEB-1', 'WEB-2']);
    });
    expect(screen.getByRole('button', { name: 'Assignee Ann Lee' })).toBeInTheDocument();
  });

  it('clears everything with Reset, which keeps its place while no filter is on', async () => {
    const user = userEvent.setup();
    await open(`assignee=${ANN}&due=today&tab=1`);
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(address()).toBe(`${PATH}?tab=1`);
    expect(shown()).toEqual(['WEB-1', 'WEB-2', 'WEB-3']);
    expect(screen.getByText('Reset').closest('button')).toHaveClass('invisible');
  });

  it('switches a priority off again when pressed twice before the board has seen it', async () => {
    const user = userEvent.setup();
    await open();
    router.held = true;
    await togglePriority(user, 'Low');
    await togglePriority(user, 'Low');
    expect(address()).toBe(PATH);
  });

  it('says that the members failed to load, and reads them again', async () => {
    const user = userEvent.setup();
    let failing = true;
    nativeReplace({ __NA: true }, '', `${PATH}?assignee=${ANN}`);
    server.use(
      http.get(url, () => HttpResponse.json(boardWith([[mine, free], [], [], []]))),
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/assignees`, () =>
        failing
          ? HttpResponse.json(
              { statusCode: 500, code: 'server.internal', message: 'No', error: 'No' },
              { status: 500 },
            )
          : HttpResponse.json([ann]),
      ),
    );
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);
    const again = await screen.findByRole('button', { name: 'Reload members' });
    expect(screen.getByText(/The server answered with an error/)).toBeInTheDocument();
    // The filter of the address and the other controls go on working.
    expect(shown()).toEqual(['WEB-1']);
    expect(screen.getByRole('button', { name: 'Assignee Chosen member' })).toBeEnabled();

    failing = false;
    await user.click(again);
    expect(screen.getByRole('button', { name: /^Priority:/ })).toHaveFocus();
    expect(await screen.findByRole('button', { name: 'Assignee Ann Lee' })).toBeInTheDocument();
    expect(screen.queryByText(/The server answered with an error/)).not.toBeInTheDocument();
  });

  it('says that nothing matches as soon as a waiting move hides the last card', async () => {
    const user = userEvent.setup();
    const late = { ...card(4, 'Late', 'a1'), dueAt: '2020-01-01T00:00:00.000Z' };
    await open('due=overdue', () => boardWith([[late], [], [], []]));
    server.use(
      http.post(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/:task/move`, async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    expect(screen.queryByText('No tasks match the filters')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Move WEB-4 to…' }));
    await user.click(screen.getByRole('menuitem', { name: 'Done' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'To the top' }));
    await waitFor(() => {
      expect(shown()).toEqual([]);
    });
    expect(screen.getByText('No tasks match the filters')).toBeInTheDocument();
  });

  it('keeps the focus on the filters after Reset, on the assignee field', async () => {
    const user = userEvent.setup();
    await open('assignee=none');
    await screen.findByRole('button', { name: 'Assignee No assignee' });
    screen.getByRole('button', { name: 'Reset' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Assignee Everyone' })).toHaveFocus();
  });

  it('gives the focus to the priority while the members are still being read', async () => {
    const user = userEvent.setup();
    nativeReplace({ __NA: true }, '', `${PATH}?assignee=none`);
    server.use(
      http.get(url, () => HttpResponse.json(boardWith([[free], [], [], []]))),
      http.get(`/api/workspaces/${SLUG}/projects/${KEY}/assignees`, async () => {
        await delay('infinite');
        return HttpResponse.json([]);
      }),
    );
    renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);
    await screen.findByRole('region', { name: 'Project board' });
    // Nothing to choose from yet.
    expect(screen.getByRole('button', { name: 'Assignee Loading…' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByRole('button', { name: /^Priority:/ })).toHaveFocus();
  });

  it('puts the filters above what comes and goes by itself', async () => {
    let failing = false;
    server.use(
      http.get(url, () =>
        failing
          ? HttpResponse.json(
              { statusCode: 500, code: 'server.internal', message: 'No', error: 'No' },
              { status: 500 },
            )
          : HttpResponse.json(boardWith()),
      ),
    );
    const { queryClient } = renderWithApi(<ProjectBoard workspaceSlug={SLUG} projectKey={KEY} />);
    const filters = await screen.findByRole('group', { name: 'Board filters' });
    failing = true;
    await act(() => queryClient.invalidateQueries());
    const failed = await screen.findByText('Couldn’t refresh the board');
    for (const below of [failed, screen.getByText('No tasks yet')]) {
      expect(filters.compareDocumentPosition(below)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it('keeps a filter for somebody who is not in the project and shows no cards', async () => {
    await open(`assignee=${GONE}`);
    expect(shown()).toEqual([]);
    expect(
      await screen.findByRole('button', { name: 'Assignee Not in this project' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset' })).not.toHaveClass('invisible');
    expect(screen.getByText('No tasks match the filters')).toBeInTheDocument();
    expect(within(column('To do')).getByText('Nothing matches')).toBeInTheDocument();
    expect(within(column('In progress')).getByText('No tasks')).toBeInTheDocument();
    expect(replaced).not.toHaveBeenCalled();
  });

  it('hides and shows cards that a live event changes', async () => {
    let board = boardWith([[mine], [free], [], []]);
    const { queryClient } = await open(`assignee=${ANN}`, () => board);
    expect(shown()).toEqual(['WEB-1']);
    // What `task:updated` does: the board is read again.
    board = boardWith([[{ ...mine, assignee: null }], [{ ...free, assignee: ann }], [], []]);
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(shown()).toEqual(['WEB-3']);
    });
  });

  it('drops a card above a shown one with the hidden card above it as the neighbour', async () => {
    const user = userEvent.setup();
    let sent: unknown;
    await open(`assignee=${ANN}`, () => boardWith([[free, mine], [calm], [], []]));
    server.use(
      http.post(`/api/workspaces/${SLUG}/projects/${KEY}/tasks/:task/move`, async ({ request }) => {
        sent = await request.json();
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    // The menu's «To the top» of the column names the hidden first card.
    await user.click(screen.getByRole('button', { name: 'Move WEB-2 to…' }));
    await user.click(screen.getByRole('menuitem', { name: 'To do' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'To the top' }));
    await waitFor(() => {
      expect(sent).toMatchObject({ toColumnId: columnIds[0], afterId: free.id });
    });
  });

  it('moves a card from "overdue" to "today" and on by itself', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
    });
    // Local noon: the zone of the test machine is the zone of the card.
    vi.setSystemTime(new Date(2026, 11, 30, 12, 0, 0));
    const soon = { ...card(4, 'Soon', 'a1'), dueAt: new Date(2026, 11, 30, 13, 0).toISOString() };
    await open('due=overdue', () => boardWith([[soon], [], [], []]));
    expect(shown()).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(60 * 60_000 + 1000));
    expect(shown()).toEqual(['WEB-4']);
    expect(screen.getByRole('link', { name: /Soon/ })).toHaveTextContent(/overdue/i);
  });

  it('empties "today" at midnight, and after a sleep as soon as the tab is shown', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
    });
    vi.setSystemTime(new Date(2026, 11, 30, 23, 0, 0));
    const tonight = {
      ...card(4, 'Tonight', 'a1'),
      dueAt: new Date(2026, 11, 30, 23, 30).toISOString(),
    };
    const morrow = {
      ...card(5, 'Morrow', 'a2'),
      dueAt: new Date(2026, 11, 31, 9, 0).toISOString(),
    };
    await open('due=today', () => boardWith([[tonight, morrow], [], [], []]));
    expect(shown()).toEqual(['WEB-4']);
    await act(() => vi.advanceTimersByTimeAsync(60 * 60_000 + 1000));
    expect(shown()).toEqual(['WEB-5']);

    // A sleeping tab: the clock jumps, the timer has not fired.
    vi.setSystemTime(new Date(2027, 0, 1, 8, 0, 0));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(shown()).toEqual([]);
  });
});
