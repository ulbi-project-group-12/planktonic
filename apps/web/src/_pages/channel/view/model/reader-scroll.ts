import { useEffect, useRef } from 'react';

/** How long after the reader's input a scroll is still theirs: a smooth one takes many frames. */
const INPUT_MS = 1_000;
const SCROLL_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'End',
  'Home',
  'PageDown',
  'PageUp',
  'Tab',
  ' ',
]);

/**
 * Calls `onScroll` when the reader scrolls `list` by hand: with a wheel, a finger, a key or the
 * scrollbar. A scroll the page makes itself has no such input before it. Neither does a press on a
 * message count: its input moves nothing.
 *
 * What the reader did before `list` or `phase` changed explains no later scroll.
 */
export function useReaderScroll(
  list: HTMLElement | null,
  phase: string | null,
  onScroll: () => void,
) {
  const onScrollRef = useRef(onScroll);
  useEffect(() => {
    onScrollRef.current = onScroll;
  });
  useEffect(() => {
    if (!list || phase === null) return undefined;
    let inputAt = Number.NEGATIVE_INFINITY;
    let holdsScrollbar = false;
    const note = () => {
      inputAt = performance.now();
    };
    const listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    list.addEventListener(
      'wheel',
      (event) => {
        // With Ctrl it zooms the page.
        if (event.deltaY !== 0 && !event.ctrlKey) note();
      },
      options,
    );
    list.addEventListener('touchmove', note, options);
    list.addEventListener(
      'pointerdown',
      (event) => {
        // The rows cover the list: only its scrollbar is the list itself.
        holdsScrollbar = event.target === list && event.pointerType === 'mouse';
      },
      options,
    );
    // No pointer event tells of the drag, and in some browsers none of its end: the next move does.
    for (const type of ['pointerup', 'pointermove'] as const) {
      document.addEventListener(
        type,
        (event) => {
          if (event.buttons === 0) holdsScrollbar = false;
        },
        options,
      );
    }
    document.addEventListener(
      'keydown',
      ({ key, target }) => {
        // With the focus nowhere the keys scroll the list that was pressed last.
        const forList =
          target === document.body || (target instanceof Node && list.contains(target));
        if (forList && SCROLL_KEYS.has(key)) note();
      },
      options,
    );
    list.addEventListener(
      'scroll',
      () => {
        if (holdsScrollbar || performance.now() - inputAt < INPUT_MS) onScrollRef.current();
      },
      options,
    );
    return () => {
      listeners.abort();
    };
  }, [list, phase]);
}
