'use client';

import { useCallback, useEffect, useRef } from 'react';

/** Focus is lost when the control that had it left the page or cannot be used any more. */
const isLost = () =>
  document.activeElement === null ||
  document.activeElement === document.body ||
  document.activeElement.matches(':disabled');

/**
 * Keeps the keyboard in a list whose own controls vanish or turn off under it: "Load more" on the
 * last page, "Next" onto the last page, "Reset filters". Call `keep` on the press; once the answer
 * is in (`busy` is false) a lost focus goes to "Load more" if there is one, else to the table.
 */
export function useKeepFocus(busy: boolean) {
  const listRef = useRef<HTMLDivElement>(null);
  const wantedRef = useRef(false);

  useEffect(() => {
    if (!wantedRef.current || busy) return;
    wantedRef.current = false;
    if (!isLost()) return;
    const target =
      listRef.current?.querySelector<HTMLElement>('[data-slot="load-more"] button:enabled') ??
      listRef.current?.querySelector<HTMLElement>('table');
    target?.focus({ preventScroll: true });
  });

  const keep = useCallback(() => {
    wantedRef.current = true;
  }, []);

  return { listRef, keep };
}
