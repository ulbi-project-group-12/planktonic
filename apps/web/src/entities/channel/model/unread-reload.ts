import type { Query, QueryClient } from '@tanstack/react-query';
import { hasApiStatus, sessionStore } from '@/shared/api';
import {
  beginListLoad,
  endListLoad,
  isUnreadList,
  listsWith,
  noteListEdit,
  settleLoadedList,
  type UnreadDoubt,
} from './unread-cache';

/** How long no message may arrive in a doubtful channel before its list is loaded again. */
const QUIET_MS = 5_000;
/** In a chat that never pauses that long, the list is loaded this long after the first doubt. */
const PATIENCE_MS = 60_000;
/** Doubts load one list at most this often, however many channels raise them. */
const RECOUNT_GAP_MS = 15_000;
/**
 * Nothing tells of a lost event when no other one follows it (UL-796). So each channel that had live
 * events is checked once after a pause this long, and up to `CALM_SPREAD_MS` more: the tabs of all
 * its members heard the same last event. A tab makes one such check in `CALM_GAP_MS`.
 */
const CALM_MS = 30_000;
const CALM_SPREAD_MS = 30_000;
const CALM_GAP_MS = 60_000;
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
  /** When the last load for doubts really started: a paused one waits for the network. */
  recountedAt?: number;
  failures: number;
  /** How many of them were a 401: only these run out. */
  unauthorized: number;
  retry?: ReturnType<typeof setTimeout>;
  /** When the last of the attempts after a 401 failed: only a new access token brings another. */
  gaveUpAt?: number;
  /** The last load failed: the next one is the retry's business, however many events arrive. */
  failed: boolean;
  /** Only a server answer makes the list good again, whatever is written into the cache. */
  stale: boolean;
  /** A doubt came up during the running load, so its answer does not settle it. */
  doubtedWhileLoading: boolean;
  /** A reload was asked for during the running load. */
  again: boolean;
  /** The next load that starts is one for doubts. */
  recount: boolean;
  /** When events last loaded the list at once. */
  burst: number[];
}

/** Why a list is to be loaded again: the count of one of its channels, or of any. */
interface Doubt {
  since: number;
  /** When its channel will have paused for long enough; each message there moves it. */
  quietAt: number;
  /** The list is not loaded for this doubt sooner than this after the last load for doubts. */
  gap: number;
  /** Only a check to make once the channel is calm. An earlier load does not replace it. */
  calm?: true;
}

const ANY_CHANNEL = '';
/** The check of a calm channel is kept beside a real doubt about its count. */
const calmKey = (channelId: string) => `calm:${channelId}`;

/**
 * Keeps the unread lists converging with the server without any action by the user (UL-800):
 * - a list whose load failed is loaded again after a growing pause until a load succeeds. A live
 *   event written into it does not make it look loaded. A 401 is repeated a few times only; after
 *   that the next connection or the next access token loads the lists (UL-808);
 * - a list whose count is in doubt is loaded once, after a pause in the channel the doubt is about:
 *   messages in other channels do not put it off (UL-808);
 * - a list is loaded once more after the live events of a channel have stopped, however sure its count
 *   looks: the last event may have been lost (UL-796);
 * - an answer keeps what arrived while it was on its way, so messages never restart a load.
 */
export interface UnreadReload {
  /** A foreign message was counted; `doubt` names the lists that only a load can confirm. */
  messageCounted: (channelId: string, doubt: UnreadDoubt) => void;
  /** A live event of this channel came: its lists are checked once no more of them come. */
  heard: (channelId: string) => void;
  /** The count of this channel is in doubt in these lists, by default in all that may have it. */
  suspect: (channelId: string, hashes?: readonly string[]) => void;
  /** Loads these lists now, all of them by default; not a list that waits for its retry. */
  now: (hashes?: readonly string[]) => void;
  /** The last load of this list failed, and no later one has been answered yet. */
  failed: (hash: string) => boolean;
  stop: () => void;
}

const reloads = new WeakMap<QueryClient, UnreadReload>();

export function createUnreadReload(queryClient: QueryClient): UnreadReload {
  const cache = queryClient.getQueryCache();
  const lists = new Map<string, ListState>();
  /** The doubts of each list, by channel. A load settles all of them. */
  const suspects = new Map<string, Map<string, Doubt>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  /** When a list was last loaded only to check a calm channel, whichever list it was. */
  let calmCheckAt = Number.NEGATIVE_INFINITY;

  const stateOf = (hash: string): ListState => {
    let state = lists.get(hash);
    if (!state) {
      state = {
        failures: 0,
        unauthorized: 0,
        failed: false,
        stale: false,
        doubtedWhileLoading: false,
        again: false,
        recount: false,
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

  const doubtDueAt = (hash: string, { since, quietAt, gap, calm }: Doubt): number => {
    const { recountedAt = Number.NEGATIVE_INFINITY } = stateOf(hash);
    const lastAt = calm ? Math.max(recountedAt, calmCheckAt) : recountedAt;
    return Math.max(lastAt + gap, Math.min(quietAt, since + PATIENCE_MS));
  };
  const dueAt = (hash: string): number =>
    Math.min(...[...(suspects.get(hash)?.values() ?? [])].map((doubt) => doubtDueAt(hash, doubt)));
  /** A load settles every doubt, but an event may still be lost before the channel is calm. */
  const settleDoubts = (hash: string, now = 0) => {
    const doubts = suspects.get(hash);
    for (const [key, { calm, quietAt }] of doubts ?? []) {
      if (!calm || quietAt <= now) doubts?.delete(key);
    }
    if (doubts?.size === 0) suspects.delete(hash);
  };
  const loadSuspects = () => {
    const now = Date.now();
    let calmChecked = false;
    for (const hash of [...suspects.keys()]) {
      const due = [...(suspects.get(hash)?.values() ?? [])].filter(
        (doubt) => doubtDueAt(hash, doubt) <= now,
      );
      if (due.length === 0) continue;
      settleDoubts(hash, now);
      const state = stateOf(hash);
      const query = cache.get(hash);
      const status = query?.state.fetchStatus;
      // The retry to come answers everything. One on its way may have been counted before the last
      // event was lost, so a calm channel needs another load after it.
      const retrying = status === 'fetching' && due.some(({ calm }) => calm);
      if (state.failed && !retrying) continue;
      state.recount = true;
      if (status === 'idle') {
        load(hash);
        // A hidden or offline list asks nothing now, and leaves the turn to the others.
        const asked = query?.state.fetchStatus === 'fetching';
        if (asked && due.every(({ calm }) => calm)) calmChecked = true;
      }
      // A paused load has asked nothing yet: its answer will settle this doubt.
      else if (status !== 'paused') state.again = true;
    }
    // Only now: a channel in several lists is checked in all of them together.
    if (calmChecked) calmCheckAt = now;
    wait();
  };
  const wait = () => {
    clearTimeout(timer);
    if (suspects.size === 0) return;
    const next = Math.min(...[...suspects.keys()].map(dueAt));
    timer = setTimeout(loadSuspects, Math.max(0, next - Date.now()));
  };
  const suspect = (hash: string, channelId = ANY_CHANNEL, gap = RECOUNT_GAP_MS) => {
    const now = Date.now();
    const state = stateOf(hash);
    state.doubtedWhileLoading = true;
    const doubts = suspects.get(hash) ?? new Map<string, Doubt>();
    const known = doubts.get(channelId);
    doubts.set(channelId, {
      since: known?.since ?? now,
      quietAt: now + QUIET_MS,
      gap: Math.min(gap, known?.gap ?? gap),
    });
    suspects.set(hash, doubts);
  };
  /**
   * A count that may be one too high says nothing new after the load that follows it, and the next
   * message raises the same doubt: such loads are at least `PATIENCE_MS` apart.
   */
  const suspectRarely = (hash: string, channelId?: string) => {
    suspect(hash, channelId, PATIENCE_MS);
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
      state.recount = false;
      suspect(hash);
      wait();
    }
  };

  const onStart = (state: ListState) => {
    if (!state.recount) return;
    state.recountedAt = Date.now();
    // The load to come after this one is for doubts as well.
    state.recount = state.again;
  };
  const onFetch = (hash: string, state: ListState) => {
    clearTimeout(state.retry);
    state.gaveUpAt = undefined;
    state.doubtedWhileLoading = false;
    beginListLoad(queryClient, hash);
  };
  const retryLater = (query: Query, state: ListState) => {
    clearTimeout(state.retry);
    if (hasApiStatus(query.state.error, 401) && state.unauthorized > UNAUTHORIZED_RETRIES) {
      state.gaveUpAt = Date.now();
      return;
    }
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
    state.recount = false;
    state.failures += 1;
    if (hasApiStatus(query.state.error, 401)) state.unauthorized += 1;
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
    Object.assign(state, {
      failures: 0,
      unauthorized: 0,
      failed: false,
      stale: false,
      again: false,
    });
    state.loadedAt = Date.now();
    if (!state.doubtedWhileLoading) settleDoubts(hash);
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
    if (
      (action.type === 'fetch' || action.type === 'continue') &&
      query.state.fetchStatus === 'fetching'
    ) {
      onStart(state);
    }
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

  // A new token proves that the session works again (UL-808). The load itself may have asked for it
  // and been refused all the same, so this too is at most one attempt in `LONGEST_RETRY_MS`.
  const stopWatchingSession = sessionStore.subscribe(({ accessToken }, previous) => {
    if (accessToken === undefined || accessToken === previous.accessToken) return;
    for (const [hash, state] of lists) {
      if (state.gaveUpAt === undefined) continue;
      clearTimeout(state.retry);
      state.retry = setTimeout(
        () => {
          load(hash);
        },
        Math.max(0, state.gaveUpAt + LONGEST_RETRY_MS - Date.now()),
      );
    }
  });

  const all = () => cache.findAll({ predicate: isUnreadList }).map((query) => query.queryHash);
  const reload: UnreadReload = {
    messageCounted: (channelId, { skipped, raised }) => {
      const id = channelId.toLowerCase();
      for (const hash of skipped) suspect(hash, id);
      for (const hash of raised) {
        const { loadedAt } = stateOf(hash);
        if (loadedAt !== undefined && Date.now() - loadedAt < LATE_EVENT_MS) {
          suspectRarely(hash, id);
        }
      }
      for (const doubts of suspects.values()) {
        for (const doubt of [doubts.get(id), doubts.get(ANY_CHANNEL)]) {
          if (doubt) doubt.quietAt = Date.now() + QUIET_MS;
        }
      }
      wait();
    },
    heard: (channelId) => {
      // From the last event on, not from the first: a stream is not checked while it goes on.
      const since = Date.now();
      const quietAt = since + CALM_MS + CALM_SPREAD_MS * Math.random();
      for (const hash of listsWith(queryClient, channelId)) {
        const doubts = suspects.get(hash) ?? new Map<string, Doubt>();
        doubts.set(calmKey(channelId.toLowerCase()), {
          since,
          quietAt,
          gap: CALM_GAP_MS,
          calm: true,
        });
        suspects.set(hash, doubts);
      }
      wait();
    },
    suspect: (channelId, hashes = listsWith(queryClient, channelId)) => {
      for (const hash of hashes) suspect(hash, channelId.toLowerCase());
      wait();
    },
    now: (hashes = all()) => {
      for (const hash of hashes) reloadOne(hash);
    },
    failed: (hash) => lists.get(hash)?.failed ?? false,
    stop: () => {
      stopped = true;
      unsubscribe();
      stopWatchingSession();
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

/**
 * Loads the lists again once the channel has paused, or after a minute: its count may be wrong.
 * Without the live events there is nothing to wait for.
 */
export function doubtUnreadCount(
  queryClient: QueryClient,
  channelId: string,
  hashes?: readonly string[],
): void {
  const reload = reloads.get(queryClient);
  if (reload) reload.suspect(channelId, hashes);
  else reloadUnreadLists(queryClient);
}
