import { notifyManager, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { getSessionStamp } from './session';

/** How long the data on screen may wait for the read that follows a connect. */
export const CONFIRM_LIMIT_MS = 2_000;
/**
 * The same for a page where the person is reading or typing (UL-1120). Longer: a slow but healthy
 * server must not take a conversation away on every reconnect. A read that fails hides it at once.
 */
export const PAGE_CONFIRM_LIMIT_MS = 10_000;

interface UnconfirmedRule {
  covers: (query: Query) => boolean;
  /** Whether somebody sees the data now. By default: whether a switched-on observer has it. */
  isOnScreen?: (query: Query) => boolean;
  /** Reads a query whole again after "load more" has taken the place of its reread. */
  reread?: (query: Query) => unknown;
  /**
   * For a page with a text field (UL-1120): the data stays in the cache, so that the page stays
   * mounted with the typed text, and the page hides it by {@link unconfirmedState}.
   */
  keepsData?: boolean;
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
  /** Another object after every connect. */
  since: object;
  /** Ends the doubt. */
  confirm: () => void;
  /** Gives the data on screen the whole limit again. */
  extend: () => void;
}

/** `late`: nobody has answered yet. `failed`: a read has failed, and none has succeeded since. */
export type UnconfirmedState = 'late' | 'failed';

/** The queries whose data is taken out, or hidden by its page, until a read succeeds. */
const heldBack = new WeakMap<Query, UnconfirmedState>();
const openDoubts = new WeakMap<Query, Doubt>();
const listeners = new Set<() => void>();

function tellListeners(): void {
  // Together with what React Query tells its observers: the new data and the end of the hiding
  // reach the screen in one step.
  notifyManager.schedule(() => {
    for (const listener of listeners) listener();
  });
}

/** Calls the listener when {@link unconfirmedState} of some query may have changed. */
export function onUnconfirmedChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Why a page must not show the cached data of the query, or `null` when it may. */
export function unconfirmedState(
  queryClient: QueryClient,
  queryKey: QueryKey,
): UnconfirmedState | null {
  const query = queryClient.getQueryCache().find({ queryKey });
  return (query && heldBack.get(query)) ?? null;
}

/**
 * For a catch-up that reads only what the cached data misses, outside its query. Begin it before the
 * first request. `confirm` says that the requests have succeeded: that ends a doubt which is still
 * open, but brings nothing hidden back, as it is no full read. Returns whether all is confirmed;
 * otherwise `readWhole` reads the query, whose answer then decides.
 */
export function beginPartialRead(queryClient: QueryClient, queryKey: QueryKey) {
  const find = () => {
    const query = queryClient.getQueryCache().find({ queryKey });
    return query && openDoubts.get(query);
  };
  const since = find()?.since;
  const session = getSessionStamp();
  return {
    isInDoubt: () => find() !== undefined,
    confirm: (): boolean => {
      const doubt = find();
      if (!doubt) return true;
      if (doubt.limit === undefined || doubt.since !== since) return false;
      doubt.confirm();
      return true;
    },
    /**
     * The requests have succeeded, and the query is to be read after them: the server answers and
     * lets the person in, so that read has the whole limit to itself.
     */
    extend: (): void => {
      const doubt = find();
      if (doubt?.since === since) doubt?.extend();
    },
    readWhole: async (): Promise<void> => {
      // The query is the next person's by now.
      if (session !== getSessionStamp()) return;
      // A read on its way is joined only if it was asked after the connect.
      await queryClient.invalidateQueries(
        { queryKey, exact: true },
        { cancelRefetch: find()?.isReading !== true },
      );
    },
  };
}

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
 *
 * With `keepsData` nothing leaves the cache: live events go on changing the data, and the page hides
 * it for as long as `unconfirmedState` says so. Two more things differ, as somebody reads or types
 * there. The limit is {@link PAGE_CONFIRM_LIMIT_MS}. And a read that fails while the socket is down
 * hides nothing: the one that follows the next connect decides.
 */
export function keepUnconfirmedDataOut(
  queryClient: QueryClient,
  {
    covers,
    isOnScreen = (query) => query.isActive(),
    reread = (query) => queryClient.invalidateQueries({ predicate: (other) => other === query }),
    keepsData = false,
  }: UnconfirmedRule,
): UnconfirmedKeeper {
  const cache = queryClient.getQueryCache();
  const doubts = new Map<Query, Doubt>();
  const limitMs = keepsData ? PAGE_CONFIRM_LIMIT_MS : CONFIRM_LIMIT_MS;
  let isHeard = false;

  const open = (query: Query): Doubt => {
    const doubt: Doubt = {
      limit: undefined,
      isReading: false,
      since: {},
      confirm: () => {
        confirm(query);
      },
      extend: () => {
        if (doubt.limit === undefined) return;
        clearTimeout(doubt.limit);
        startLimit(query, doubt);
      },
    };
    doubts.set(query, doubt);
    openDoubts.set(query, doubt);
    return doubt;
  };

  const startLimit = (query: Query, doubt: Doubt) => {
    doubt.limit = setTimeout(() => {
      holdBack(query, 'late');
      // Somebody has cancelled the reread: without a new one the list would load for ever.
      if (isOnScreen(query) && query.state.fetchStatus === 'idle') void reread(query);
    }, limitMs);
  };

  const confirm = (query: Query) => {
    clearTimeout(doubts.get(query)?.limit);
    doubts.delete(query);
    openDoubts.delete(query);
    if (heldBack.delete(query)) tellListeners();
  };
  const holdBack = (query: Query, state: UnconfirmedState) => {
    const doubt = doubts.get(query) ?? open(query);
    clearTimeout(doubt.limit);
    doubt.limit = undefined;
    const known = heldBack.get(query);
    if (known !== state) {
      heldBack.set(query, state);
      tellListeners();
    }
    if (!keepsData) drop(query);
  };

  const unsubscribe = cache.subscribe((event) => {
    const query = event.query as Query;
    if (event.type === 'removed') confirm(query);
    if (event.type !== 'updated') return;
    const action = event.action as { type: string; manual?: boolean };
    const doubt = doubts.get(query);
    if (!doubt) {
      if (action.type === 'error' && !isHeard && !keepsData && covers(query)) {
        holdBack(query, 'failed');
      }
      return;
    }
    // A read from before the connect says nothing. Without `keepsData` it has been cancelled.
    const isAsked = doubt.isReading || !keepsData;
    const isIdle = query.state.fetchStatus === 'idle';
    if (action.type === 'fetch') doubt.isReading = true;
    // Somebody who hears an answer first may write to the data on it: then the write is heard here
    // before the answer. A write during a read leaves the read running.
    const isAnswered =
      action.type === 'success' && (action.manual ? doubt.isReading && isIdle : isAsked);
    const isCancelled = doubt.isReading && isIdle && action.type === 'setState';
    if (isIdle) doubt.isReading = false;
    if (isAnswered) {
      if (!isNextPage(query)) {
        confirm(query);
        return;
      }
      // "Load more" has replaced the reread: the pages before this one are still the old ones.
      if (!action.manual) void reread(query);
    }
    if (action.type === 'error' && isAsked) {
      // A page of older messages that could not be loaded says nothing of those on screen.
      if (keepsData && isNextPage(query)) void reread(query);
      else holdBack(query, 'failed');
    } else if (isCancelled && keepsData) {
      // An own change (an edit, a reaction, a task) has given the read up and writes its result now.
      // Then the page is read again: nothing else would end the doubt.
      setTimeout(() => {
        const isStill = doubts.get(query) === doubt && query.state.fetchStatus === 'idle';
        if (isStill) void reread(query);
      });
    } else if (doubt.limit === undefined && !keepsData) drop(query);
  });

  return {
    doubt: () => {
      isHeard = true;
      // No answer asked before now may confirm the data. The cancel takes effect at once.
      // A page's own catch-up decides which of its reads go on: here they only confirm nothing.
      if (!keepsData) void queryClient.cancelQueries({ predicate: covers });
      for (const query of cache.findAll({ predicate: covers })) {
        const doubt = doubts.get(query);
        if (doubt) {
          doubt.since = {};
          doubt.isReading = false;
        }
        const isLost = query.state.status !== 'success' && !keepsData;
        if (!isOnScreen(query) || isLost) {
          // Nothing to doubt in a query that has never been read.
          if (doubt !== undefined || query.state.data !== undefined) holdBack(query, 'late');
          // Opened again, a page reads it whatever its age.
          if (keepsData) query.invalidate();
        } else if (!doubt && query.state.data !== undefined) {
          // Connects one after another share the limit of the first.
          startLimit(query, open(query));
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
