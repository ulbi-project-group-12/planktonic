import type { Query, QueryClient } from '@tanstack/react-query';

/** How long the rows on screen may wait for the read that follows a connect. */
export const CONFIRM_LIMIT_MS = 2_000;

interface ListOfRows {
  matches: (query: Query) => boolean;
  /** Reads the whole list again. */
  reread: () => unknown;
}

/** Whether the read, or the last one, asks for one more page and leaves the loaded ones as they are. */
function isNextPage(query: Query): boolean {
  return query.state.fetchMeta?.fetchMore !== undefined;
}

/** Whether somebody sees the rows now: a closed center keeps its observer. */
function isOnScreen(query: Query): boolean {
  return query.observers.some(({ options }) => options.meta?.isOnScreen === true);
}

/** Takes the rows out. A failed list stays failed; any other is loading, like one never read. */
function drop(query: Query): void {
  const { data, error } = query.state;
  if (data === undefined) return;
  query.setState({ data: undefined, status: error ? 'error' : 'pending' });
}

/**
 * Rows read before a connect may name what the person has lost since: the event that said so was
 * missed, and nothing tells whether there was one (UL-1113). From `doubt()` on only a full read
 * asked later confirms the list. Rows on screen stay for {@link CONFIRM_LIMIT_MS} at most, so a
 * healthy reread changes nothing that did not change on the server. When it fails or takes longer,
 * the rows leave the cache, whatever their type, and no live event has anything to bring back.
 * Rows that are not on screen (a closed center), or that a failed read hides already, leave at once.
 * While the socket is down the events are not heard, so a read that fails then takes the rows too.
 *
 * As in `keepRefusedDataOut`, one removal is not enough: a cancelled read restores the state saved
 * for it, and a next page brings the older ones along. So every update is checked until the read
 * succeeds.
 *
 * Subscribe it before whatever writes to the list on its answer: that write is not the answer.
 */
export function keepUnconfirmedRowsOut(
  queryClient: QueryClient,
  { matches, reread }: ListOfRows,
): { doubt: () => void; unheard: () => void; stop: () => void } {
  const cache = queryClient.getQueryCache();
  let state: 'confirmed' | 'doubted' | 'dropped' = 'confirmed';
  /** Whether the events of a loss reach this tab: from a connect to the next disconnect. */
  let isHeard = false;
  let limit: ReturnType<typeof setTimeout> | undefined;

  const endLimit = () => {
    clearTimeout(limit);
    limit = undefined;
  };
  const dropAll = () => {
    endLimit();
    state = 'dropped';
    for (const query of cache.findAll({ predicate: matches })) drop(query);
  };
  const unsubscribe = cache.subscribe((event) => {
    if (event.type !== 'updated') return;
    const query = event.query as Query;
    if (!matches(query)) return;
    const action = event.action as { type: string; manual?: boolean };
    if (state === 'confirmed' && (isHeard || action.type !== 'error')) return;
    if (action.type === 'success' && !action.manual) {
      if (!isNextPage(query)) {
        endLimit();
        state = 'confirmed';
        return;
      }
      // "Load more" has replaced the reread: the pages before this one are still the old ones.
      reread();
    }
    if (action.type === 'error') dropAll();
    else if (state === 'dropped') drop(query);
  });

  return {
    doubt: () => {
      isHeard = true;
      // No answer asked before now may confirm the rows. The cancel takes effect at once.
      void queryClient.cancelQueries({ predicate: matches });
      const isShown = cache
        .findAll({ predicate: matches })
        .some((query) => isOnScreen(query) && query.state.status === 'success');
      if (state === 'dropped' || !isShown) {
        dropAll();
        return;
      }
      state = 'doubted';
      // Connects one after another share the limit of the first.
      limit ??= setTimeout(dropAll, CONFIRM_LIMIT_MS);
    },
    unheard: () => {
      isHeard = false;
    },
    stop: () => {
      endLimit();
      unsubscribe();
    },
  };
}
