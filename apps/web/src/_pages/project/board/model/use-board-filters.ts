'use client';

import { useSearchParams } from 'next/navigation';
import { type BoardFilters, boardFiltersQuery, parseBoardFilters } from './board-filters';

/** A choice, made on the filters as the address has them at that moment. */
export type BoardFiltersChange = (filters: BoardFilters) => BoardFilters;

/**
 * The filters in the page address (UL-302). The address is rewritten with the browser's own
 * `replaceState`, which the Next router takes into `useSearchParams` (its «Native History API»):
 * no request, so it also works offline, and no history entry. A choice is made on the address,
 * not on what is rendered, which may not have caught up with the choice before.
 */
export function useBoardFilters(): [BoardFilters, (change: BoardFiltersChange) => void] {
  const searchParams = useSearchParams();

  const write = (change: BoardFiltersChange) => {
    const { pathname, search, hash } = window.location;
    const current = new URLSearchParams(search);
    const query = boardFiltersQuery(change(parseBoardFilters(current)), current.toString());
    if (query === current.toString()) return;
    // `null`, not the router's own state: with that the router would not hear of the change.
    window.history.replaceState(null, '', `${pathname}${query ? `?${query}` : ''}${hash}`);
  };

  return [parseBoardFilters(searchParams), write];
}
