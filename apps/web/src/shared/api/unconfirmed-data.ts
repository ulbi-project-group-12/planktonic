import type { Query, QueryClient } from '@tanstack/react-query';

/** How long the data on screen may wait for the read that follows a connect. */
export const CONFIRM_LIMIT_MS = 2_000;

interface UnconfirmedRule {
  covers: (query: Query) => boolean;
  /** Whether somebody sees the data now. By default: whether a switched-on observer has it. */
  isOnScreen?: (query: Query) => boolean;
  /** Reads a query whole again after "load more" has taken the place of its reread. */
  reread?: (query: Query) => unknown;
}

export interface UnconfirmedKeeper {
  /** A connect after which events may have been missed. Call it before the lists are read again. */
  doubt: () => void;
  /** From now on the events of a loss reach this tab. */
  heard: () => void;
  /** They no longer do. */
  unheard: () => void;
  stop: () => void;
}

/** One query from the connect that put it in doubt until a read asked after it succeeds. */
interface Doubt {
  /** Until it fires the data stays on screen. Without it the data is taken out. */
  limit: ReturnType<typeof setTimeout> | undefined;
  /** A read asked since has begun and not ended, as far as this keeper has heard. */
  isReading: boolean;
}

/** The queries whose data is taken out until a read succeeds. */
const heldBack = new WeakSet<Query>();

/**
 * Whether the data of the query is taken out because no read has confirmed it since a connect. So
 * nobody has said that the person may not see it: unsent changes to it need not be given up.
 */
export function isDataHeldBack(query: Query): boolean {
  return heldBack.has(query);
}

/** Whether the read, or the last one, asks for one more page and leaves the loaded ones as they are. */
function isNextPage(query: Query): boolean {
  return query.state.fetchMeta?.fetchMore !== undefined;
}

/** Takes the data out. A failed query stays failed; any other is loading, like one never read. */
function drop(query: Query): void {
  const { data, error } = query.state;
  if (data === undefined) return;
  query.setState({ data: undefined, status: error ? 'error' : 'pending' });
}

/**
 * Data read before a connect may name what the person has lost since: the event that said so was
 * missed, and nothing tells whether there was one (UL-1113, UL-1115). From `doubt()` on only a full
 * read asked later confirms a query. Data on screen stays for {@link CONFIRM_LIMIT_MS} at most, so a
 * healthy reread changes nothing that did not change on the server. When it fails or takes longer,
 * the data leaves the cache, and no live event has anything to bring back. Data that is not on
 * screen, or that a failed read has left there, goes at once. While the socket is down the events
 * are not heard, so a read that fails then takes the data too; without such a read it stays.
 *
 * As in `keepRefusedDataOut`, one removal is not enough: a cancelled read restores the state saved
 * for it, and a next page brings the older ones along. So every update is checked until the read
 * succeeds.
 *
 * The component must live without the data as it does before its first read: text that is typed next
 * to a covered list has to be kept above the part that the list takes with it.
 */
export function keepUnconfirmedDataOut(
  queryClient: QueryClient,
  {
    covers,
    isOnScreen = (query) => query.isActive(),
    reread = (query) => queryClient.invalidateQueries({ predicate: (other) => other === query }),
  }: UnconfirmedRule,
): UnconfirmedKeeper {
  const cache = queryClient.getQueryCache();
  const doubts = new Map<Query, Doubt>();
  let isHeard = false;

  const confirm = (query: Query) => {
    clearTimeout(doubts.get(query)?.limit);
    doubts.delete(query);
    heldBack.delete(query);
  };
  const holdBack = (query: Query) => {
    const doubt = doubts.get(query) ?? { limit: undefined, isReading: false };
    clearTimeout(doubt.limit);
    doubt.limit = undefined;
    doubts.set(query, doubt);
    heldBack.add(query);
    drop(query);
  };

  const unsubscribe = cache.subscribe((event) => {
    const query = event.query as Query;
    if (event.type === 'removed') confirm(query);
    if (event.type !== 'updated') return;
    const action = event.action as { type: string; manual?: boolean };
    const doubt = doubts.get(query);
    if (!doubt) {
      if (action.type === 'error' && !isHeard && covers(query)) holdBack(query);
      return;
    }
    const isIdle = query.state.fetchStatus === 'idle';
    if (action.type === 'fetch') doubt.isReading = true;
    // Somebody who hears an answer first may write to the data on it: then the write is heard here
    // before the answer. A write during a read leaves the read running.
    const isAnswered = action.type === 'success' && (!action.manual || (doubt.isReading && isIdle));
    if (isIdle) doubt.isReading = false;
    if (isAnswered) {
      if (!isNextPage(query)) {
        confirm(query);
        return;
      }
      // "Load more" has replaced the reread: the pages before this one are still the old ones.
      if (!action.manual) void reread(query);
    }
    if (action.type === 'error') holdBack(query);
    else if (doubt.limit === undefined) drop(query);
  });

  return {
    doubt: () => {
      isHeard = true;
      // No answer asked before now may confirm the data. The cancel takes effect at once.
      void queryClient.cancelQueries({ predicate: covers });
      for (const query of cache.findAll({ predicate: covers })) {
        const doubt = doubts.get(query);
        if (!isOnScreen(query) || query.state.status !== 'success') {
          // Nothing to doubt in a query that has never been read.
          if (doubt !== undefined || query.state.data !== undefined) holdBack(query);
        } else if (!doubt) {
          // Connects one after another share the limit of the first.
          const limit = setTimeout(() => {
            holdBack(query);
            // Somebody has cancelled the reread: without a new one the list would load for ever.
            if (isOnScreen(query) && query.state.fetchStatus === 'idle') void reread(query);
          }, CONFIRM_LIMIT_MS);
          doubts.set(query, { limit, isReading: false });
        }
      }
    },
    heard: () => {
      isHeard = true;
    },
    unheard: () => {
      isHeard = false;
    },
    stop: () => {
      unsubscribe();
      for (const query of [...doubts.keys()]) confirm(query);
    },
  };
}
