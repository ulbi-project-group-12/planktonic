import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardResponse, BoardTask, TaskStatus } from '@app/contracts';
import { renderWithIntl } from '@/shared/lib/testing';
import { KanbanBoard } from './kanban-board';

const PAST = '2020-01-01T00:00:00.000Z';

function task(number: number, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: `0198e99f-5b4d-7b3f-b58f-${String(number).padStart(12, '0')}`,
    key: `WEB-${String(number)}`,
    number,
    title: `Task ${String(number)}`,
    position: 'a0',
    priority: 'MEDIUM',
    assignee: null,
    dueAt: null,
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

function Board({ data }: { data: BoardResponse }) {
  return <KanbanBoard board={data} workspaceSlug="alpha-team" projectKey="WEB" />;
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
    renderWithIntl(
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
    const { unmount } = renderWithIntl(<Board data={board({ TODO: tasks })} />, { locale: 'ru' });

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
    const { unmount } = renderWithIntl(<Board data={board({ TODO: tasks })} />, { locale: 'ru' });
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
