import type { Query, QueryClient } from '@tanstack/react-query';
import { hasApiStatus } from '@/shared/api';
import {
  beginListLoad,
  endListLoad,
  isUnreadList,
  noteListEdit,
  settleLoadedList,
  type UnreadDoubt,
} from './unread-cache';

/** How long no message may arrive before a doubtful list is loaded again. */
const QUIET_MS = 5_000;
/** In a chat that never pauses that long, the list is loaded this long after the first doubt. */
const PATIENCE_MS = 60_000;
/** An event is at most this late: after that, a message is not one the list had counted. */
const LATE_EVENT_MS = 30_000;
/** So many loads at once may mentions and own messages start in this time; the rest wait. */
const BURST_LOADS = 5;
const BURST_MS = 30_000;
/** The pause after a failed load: doubled by each failure, up to the longest one. */
const RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 60_000;
/** Up to this part is added to each pause, so that all tabs do not come back at the same moment. */
const RETRY_SPREAD = 0.2;
/**
 * A 401 with the session still there is a token refresh that did not get through: worth a few more
 * attempts, not endless ones. A refused refresh ends the session, and with it this subscription.
 */
const UNAUTHORIZED_RETRIES = 5;

interface ListState {
  /** When the server last answered; `undefined` before the first answer seen here. */
  loadedAt?: number;
  /** When doubts last started a load. */
  recountedAt?: number;
  failures: number;
  retry?: ReturnType<typeof setTimeout>;
  /** The last load failed: the next one is the retry's business, however many events arrive. */
  failed: boolean;
  /** Only a server answer makes the list good again, whatever is written into the cache. */
  stale: boolean;
  /** A doubt came up during the running load, so its answer does not settle it. */
  doubtedWhileLoading: boolean;
  /** A reload was asked for during the running load. */
  again: boolean;
  /** When events last loaded the list at once. */
  burst: number[];
}

/**
 * Keeps the unread lists converging with the server without any action by the user (UL-800):
 * - a list whose load failed is loaded again after a growing pause until a load succeeds. A live
 *   event written into it does not make it look loaded. A 401 is repeated a few times only; after
 *   that the next connection loads the lists;
 * - a list whose count is in doubt is loaded once, after a pause in the chat;
 * - an answer keeps what arrived while it was on its way, so messages never restart a load.
 */
export interface UnreadReload {
  /** A foreign message was counted; `doubt` names the lists that only a load can confirm. */
  messageCounted: (doubt: UnreadDoubt) => void;
  /** The count of every list is in doubt. */
  suspectAll: () => void;
  /** Loads these lists now, all of them by default; not a list that waits for its retry. */
  now: (hashes?: readonly string[]) => void;
  stop: () => void;
}

const reloads = new WeakMap<QueryClient, UnreadReload>();

export function createUnreadReload(queryClient: QueryClient): UnreadReload {
  const cache = queryClient.getQueryCache();
  const lists = new Map<string, ListState>();
  /** Doubtful lists, with the moment before which they are not loaded. */
  const suspects = new Map<string, number>();
  let suspectedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const stateOf = (hash: string): ListState => {
    let state = lists.get(hash);
    if (!state) {
      state = {
        failures: 0,
        failed: false,
        stale: false,
        doubtedWhileLoading: false,
        again: false,
        burst: [],
      };
      lists.set(hash, state);
    }
    return state;
  };
  const load = (hash: string) => {
    if (stopped) return;
    // Marks a list nobody shows; it loads when it is shown again.
    void queryClient.invalidateQueries({ predicate: (query) => query.queryHash === hash });
  };

  const loadSuspects = () => {
    const now = Date.now();
    for (const [hash, notBefore] of [...suspects]) {
      if (notBefore > now) continue;
      suspects.delete(hash);
      const state = stateOf(hash);
      if (state.failed) continue;
      state.recountedAt = now;
      if (cache.get(hash)?.state.fetchStatus === 'idle') load(hash);
      else state.again = true;
    }
    suspectedAt = now;
    wait();
  };
  const wait = () => {
    clearTimeout(timer);
    if (suspects.size === 0) return;
    const now = Date.now();
    const quiet = Math.min(QUIET_MS, Math.max(0, suspectedAt + PATIENCE_MS - now));
    timer = setTimeout(loadSuspects, Math.max(quiet, Math.min(...suspects.values()) - now));
  };
  const suspect = (hash: string, notBefore = 0) => {
    if (suspects.size === 0) suspectedAt = Date.now();
    suspects.set(hash, Math.min(notBefore, suspects.get(hash) ?? notBefore));
    stateOf(hash).doubtedWhileLoading = true;
  };
  /**
   * A count that may be one too high says nothing new after the load that follows it, and the next
   * message raises the same doubt: such loads are at least `PATIENCE_MS` apart.
   */
  const suspectRarely = (hash: string) => {
    const { recountedAt } = stateOf(hash);
    suspect(hash, recountedAt === undefined ? 0 : recountedAt + PATIENCE_MS);
  };

  const reloadOne = (hash: string) => {
    const state = stateOf(hash);
    const now = Date.now();
    state.burst = state.burst.filter((at) => now - at < BURST_MS);
    if (cache.get(hash)?.state.fetchStatus !== 'idle') {
      state.again = true;
    } else if (state.failed) {
      return;
    } else if (state.burst.length < BURST_LOADS) {
      state.burst.push(now);
      load(hash);
    } else {
      suspect(hash);
      wait();
    }
  };

  const onFetch = (hash: string, state: ListState) => {
    clearTimeout(state.retry);
    state.doubtedWhileLoading = false;
    beginListLoad(queryClient, hash);
  };
  const retryLater = (query: Query, state: ListState) => {
    clearTimeout(state.retry);
    const unauthorized = hasApiStatus(query.state.error, 401);
    if (unauthorized && state.failures > UNAUTHORIZED_RETRIES) return;
    const pause = Math.min(LONGEST_RETRY_MS, RETRY_MS * 2 ** Math.max(0, state.failures - 1));
    state.retry = setTimeout(
      () => {
        load(query.queryHash);
      },
      pause * (1 + RETRY_SPREAD * Math.random()),
    );
  };
  const onError = (query: Query, state: ListState) => {
    endListLoad(queryClient, query.queryHash);
    state.failed = true;
    state.stale = true;
    state.again = false;
    state.failures += 1;
    retryLater(query, state);
  };
  /** A cancelled load brings the state before it back, and nobody else waits for the answer. */
  const onCancel = (query: Query, state: ListState) => {
    endListLoad(queryClient, query.queryHash);
    if (state.failed) retryLater(query, state);
    else if (state.stale) {
      suspect(query.queryHash);
      wait();
    }
  };
  const onAnswer = (query: Query, state: ListState) => {
    const hash = query.queryHash;
    const { again } = state;
    clearTimeout(state.retry);
    Object.assign(state, { failures: 0, failed: false, stale: false, again: false });
    state.loadedAt = Date.now();
    if (!state.doubtedWhileLoading) suspects.delete(hash);
    if (settleLoadedList(queryClient, query)) suspectRarely(hash);
    // Not from inside the answer: the query is still busy with it.
    if (again) {
      queueMicrotask(() => {
        reloadOne(hash);
      });
    }
    wait();
  };

  const unsubscribe = cache.subscribe((event) => {
    const query = event.query as Query;
    if (!isUnreadList(query)) return;
    const hash = query.queryHash;
    if (event.type === 'removed') {
      clearTimeout(lists.get(hash)?.retry);
      lists.delete(hash);
      suspects.delete(hash);
      endListLoad(queryClient, hash);
    }
    if (event.type !== 'updated') return;
    const state = stateOf(hash);
    const { action } = event;
    if (action.type === 'fetch') onFetch(hash, state);
    else if (action.type === 'error') onError(query, state);
    else if (action.type === 'setState' && query.state.fetchStatus === 'idle') {
      onCancel(query, state);
    } else if (action.type === 'invalidate') state.stale = true;
    else if (action.type === 'success' && !action.manual) onAnswer(query, state);
    else if (action.type === 'success') noteListEdit(queryClient, query);
    // An edit of the cache or a cancelled load made the list look good.
    if (state.stale && !query.state.isInvalidated) query.invalidate();
  });
  // What happened before this subscription: a page load starts the lists first.
  for (const query of cache.findAll({ predicate: isUnreadList })) {
    const state = stateOf(query.queryHash);
    state.stale = query.state.isInvalidated;
    if (query.state.dataUpdatedAt > 0) state.loadedAt = query.state.dataUpdatedAt;
    if (query.state.fetchStatus !== 'idle') onFetch(query.queryHash, state);
    else if (query.state.status === 'error') onError(query, state);
  }

  const all = () => cache.findAll({ predicate: isUnreadList }).map((query) => query.queryHash);
  const reload: UnreadReload = {
    messageCounted: ({ skipped, raised }) => {
      for (const hash of skipped) suspect(hash);
      for (const hash of raised) {
        const { loadedAt } = stateOf(hash);
        if (loadedAt !== undefined && Date.now() - loadedAt < LATE_EVENT_MS) suspectRarely(hash);
      }
      wait();
    },
    suspectAll: () => {
      for (const hash of all()) suspect(hash);
      wait();
    },
    now: (hashes = all()) => {
      for (const hash of hashes) reloadOne(hash);
    },
    stop: () => {
      stopped = true;
      unsubscribe();
      clearTimeout(timer);
      for (const { retry } of lists.values()) clearTimeout(retry);
      endListLoad(queryClient);
      if (reloads.get(queryClient) === reload) reloads.delete(queryClient);
    },
  };
  reloads.set(queryClient, reload);
  return reload;
}

/** Loads every unread list again, by the rules above while the live events are subscribed to. */
export function reloadUnreadLists(queryClient: QueryClient): void {
  const reload = reloads.get(queryClient);
  if (reload) reload.now();
  else void queryClient.invalidateQueries({ predicate: isUnreadList });
}
