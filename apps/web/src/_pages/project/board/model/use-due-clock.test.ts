import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardResponse } from '@app/contracts';
import type { DueFilter } from './board-filters';
import { useDueClock } from './use-due-clock';

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

const boardDue = (...instants: number[]) =>
  ({
    columns: [{ tasks: instants.map((at) => ({ dueAt: new Date(at).toISOString() })) }],
  }) as BoardResponse;

function render(board: BoardResponse, due: DueFilter | undefined) {
  let renders = 0;
  const hook = renderHook(() => {
    renders += 1;
    return useDueClock(board, due, 'UTC').getTime();
  });
  return { ...hook, renders: () => renders };
}

describe('useDueClock (UL-302)', () => {
  it('moves on at the deadline with one timer, which goes with the component', () => {
    const view = render(boardDue(60_000), 'overdue');
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(view.renders()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(view.result.current).toBe(60_001);
    expect(view.renders()).toBe(2);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sets the next timer after each deadline', () => {
    const view = render(boardDue(1000, 2000), 'overdue');
    act(() => {
      vi.advanceTimersByTime(1001);
    });
    expect(view.result.current).toBe(1001);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(view.result.current).toBe(2001);
  });

  it('takes the timer away when the board is left before the deadline', () => {
    const view = render(boardDue(60_000), 'overdue');
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits the longest wait of a timer for a deadline past it, not no time at all', () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    render(boardDue(2 ** 32), 'overdue');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(setTimeoutSpy.mock.calls.map(([, delay]) => delay)).toEqual([2 ** 31 - 1]);
    setTimeoutSpy.mockRestore();
  });

  it('keeps one timer however often the tab is shown', () => {
    const view = render(boardDue(60_000), 'overdue');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(vi.getTimerCount()).toBe(1);
    // Nothing has passed: nothing to draw again.
    expect(view.renders()).toBe(1);
  });

  it('has no timer without a due filter', () => {
    render(boardDue(60_000), undefined);
    expect(vi.getTimerCount()).toBe(0);
  });
});
