'use client';

import { useEffect } from 'react';
import { searchOf } from './search';

/** How long the field must rest before the search is sent: every request is a journal record. */
const DELAY_MS = 400;

/**
 * Sends what the field holds after a pause in typing. Nothing is sent for a text the api would
 * refuse or for the one already searched. `apply` must keep its identity between renders.
 */
export function useDelayedSearch(
  text: string,
  searched: string | undefined,
  apply: (q: string | undefined) => void,
) {
  useEffect(() => {
    const next = searchOf(text);
    if (next === null || next.q === searched) return;
    const timer = window.setTimeout(() => {
      apply(next.q);
    }, DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [text, searched, apply]);
}
