import { useLayoutEffect, useRef } from 'react';

/**
 * Keeps the height a block had while its content showed: when the content is taken away (the reader
 * lost its channel), nothing below moves under a press (UL-836).
 */
export function useKeptHeight<T extends HTMLElement>(isShown: boolean) {
  const ref = useRef<T>(null);
  const heightRef = useRef(0);
  useLayoutEffect(() => {
    const block = ref.current;
    if (!block) return;
    block.style.minHeight = isShown ? '' : `${String(heightRef.current)}px`;
    if (!isShown) return;
    const measure = () => {
      heightRef.current = block.offsetHeight;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return; // jsdom
    // A narrower window or a late font changes it without a render. It only reads, so no loop.
    const observer = new ResizeObserver(measure);
    observer.observe(block);
    return () => {
      observer.disconnect();
    };
  }, [isShown]);
  return ref;
}
