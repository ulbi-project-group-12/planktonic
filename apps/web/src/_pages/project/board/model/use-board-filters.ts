'use client';

import { useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type BoardFilters, boardFiltersQuery, parseBoardFilters } from './board-filters';

/**
 * The filters in the page address (UL-302). The address follows a choice only once the router has
 * navigated, so the choices on their way are kept here: the next one is built on the latest, and
 * the board is filtered at once. An address that was not written here (Back, a link) wins.
 */
export function useBoardFilters(): [BoardFilters, (next: BoardFilters) => void] {
  const router = useRouter();
  const pathname = usePathname();
  const query = useSearchParams().toString();
  const [state, setState] = useState({ pathname, query, writes: [] as string[] });

  if (state.pathname !== pathname || state.query !== query) {
    const arrived = state.pathname === pathname ? state.writes.indexOf(query) : -1;
    setState({ pathname, query, writes: arrived < 0 ? [] : state.writes.slice(arrived + 1) });
  }
  const latest = state.writes.at(-1) ?? query;

  const write = (filters: BoardFilters) => {
    const next = boardFiltersQuery(filters, latest);
    if (next === latest) return;
    setState((known) => ({ ...known, writes: [...known.writes, next] }));
    // No history entry per click, and the page stays where it is.
    router.replace(next ? `${pathname}?${next}` : pathname, { scroll: false });
  };

  return [parseBoardFilters(new URLSearchParams(latest)), write];
}
