'use client';

import { useCallback, useSyncExternalStore } from 'react';
import type { BoardResponse } from '@app/contracts';
import { dueBorders, type DueFilter } from './board-filters';

/** The longest wait of `setTimeout`: a longer one fires at once. */
const MAX_DELAY = 2 ** 31 - 1;

/**
 * The moment the due filter judges the cards at. It changes, and renders the board again, only when
 * a deadline or midnight passes: one timer to the next such instant, and one more look when the tab
 * is shown, as a hidden or sleeping one delays its timers.
 */
export function useDueClock(
  board: BoardResponse | undefined,
  due: DueFilter | undefined,
  timeZone: string,
): Date {
  const subscribe = useCallback(
    (notify: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const schedule = () => {
        clearTimeout(timer);
        const { next } = dueBorders(board, due, Date.now(), timeZone);
        if (next === undefined) return;
        const delay = Math.min(Math.max(next - Date.now(), 0), MAX_DELAY);
        // Set again every time: a timer may fire early, or at the longest wait.
        timer = setTimeout(wake, delay);
      };
      const wake = () => {
        notify();
        schedule();
      };
      const onShown = () => {
        if (document.visibilityState === 'visible') wake();
      };
      schedule();
      document.addEventListener('visibilitychange', onShown);
      return () => {
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', onShown);
      };
    },
    [board, due, timeZone],
  );
  const read = () => dueBorders(board, due, Date.now(), timeZone).last;
  // The server has no board to filter.
  return new Date(useSyncExternalStore(subscribe, read, () => 0));
}
