import type { Mutation, Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { getSessionStamp, runCatchUp } from '@/shared/api';

/** The task queries being refreshed, and those a change reached while they were. */
const refreshing = new WeakMap<Query, Promise<void>>();
const changedMeanwhile = new WeakSet<Query>();

/** A read that waits for its moment, for every change heard until then. */
interface DelayedRead {
  timer: ReturnType<typeof setTimeout>;
  /** Whether the data shows the change by now, one per change. */
  isShown: ((data: unknown) => boolean)[];
}

const delayedReads = new WeakMap<Query, DelayedRead>();
const watchedClients = new WeakSet<QueryClient>();

function cancelDelayedRead(query: Query): void {
  clearTimeout(delayedReads.get(query)?.timer);
  delayedReads.delete(query);
}

/** A query that leaves the cache (a lost project, a sign-out) takes its delayed read with it. */
function watchRemovals(queryClient: QueryClient): void {
  if (watchedClients.has(queryClient)) return;
  watchedClients.add(queryClient);
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'removed') cancelDelayedRead(event.query as Query);
  });
}

/**
 * Reads one task query again after a task changed. Events may come in long series (a removed
 * member's tasks, somebody sorting the backlog), so changes during a refresh share one more read
 * after it instead of starting a request each. A query nobody has loaded is left alone. It is also
 * the read a delayed one was waiting for.
 */
export function refreshTaskQuery(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (!query) return Promise.resolve();
  cancelDelayedRead(query);
  const running = refreshing.get(query);
  if (running) {
    changedMeanwhile.add(query);
    return running;
  }
  const refresh = async () => {
    try {
      do {
        // A read already in flight may predate the change.
        await queryClient.cancelQueries({ queryKey });
        await queryClient.invalidateQueries({ queryKey });
      } while (changedMeanwhile.delete(query));
    } finally {
      refreshing.delete(query);
    }
  };
  const promise = refresh();
  refreshing.set(query, promise);
  return promise;
}

/** The longest wait before a whole list or board is read again because of an event (UL-909). */
export const EVENT_READ_SPREAD_MS = 3_000;

/** The wait of one tab, in an object so that a test can choose it. */
export const eventReadWait = { draw: () => Math.random() * EVENT_READ_SPREAD_MS };

/** Whether a read of this query already waits for its moment. */
export function isReadDelayed(query: Query): boolean {
  return delayedReads.has(query);
}

/**
 * Reads a whole list or board again because of an event, after a random wait: every open tab hears
 * the event in the same instant (UL-909). One wait per query, shared by the events during it. The
 * query is stale meanwhile, so a page opened or focused before the end reads at once. If every
 * change has reached the data by the end (`isShown`), nothing is read; a change without `isShown` is
 * always read.
 *
 * The wait is not counted as a catch-up (`runCatchUp`), the read is: `syncing` is about what was
 * missed while the connection was down, and that is never delayed.
 */
export function refreshTaskQueryLater(
  queryClient: QueryClient,
  queryKey: QueryKey,
  isShown: (data: unknown) => boolean = () => false,
): void {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (!query) return;
  // Nobody looks at it: it is only marked stale, for the next visit.
  if (!query.isActive()) {
    void refreshTaskQuery(queryClient, queryKey);
    return;
  }
  query.invalidate();
  const waiting = delayedReads.get(query);
  if (waiting) {
    waiting.isShown.push(isShown);
    return;
  }
  watchRemovals(queryClient);
  const session = getSessionStamp();
  const changes = [isShown];
  const timer = setTimeout(() => {
    delayedReads.delete(query);
    if (session !== getSessionStamp()) return;
    const { data, status } = query.state;
    if (status === 'success' && changes.every((isIn) => isIn(data))) return;
    void runCatchUp(() => refreshTaskQuery(queryClient, queryKey));
  }, eventReadWait.draw());
  delayedReads.set(query, { timer, isShown: changes });
}

/**
 * Takes something out of a query at once and reads it again without a wait. No read asked before
 * this call can bring it back, the refresh under way included.
 */
export function takeOutAndRefresh<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  takeOut: (data: T) => T,
): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (!query) return Promise.resolve();
  // First: a cancelled read puts back the data from before it.
  void queryClient.cancelQueries({ queryKey });
  // Not `setQueryData`: it would clear the error of a failed read.
  if (query.state.data !== undefined) query.setState({ data: takeOut(query.state.data as T) });
  return refreshTaskQuery(queryClient, queryKey);
}

/**
 * Whether own changes of the task of this card are on their way. Each of them names the query of the
 * card in its mutation key or as `card` in its variables, and has it read again once it is answered.
 * One that waits for that read too says `isAnswered` in its context before it.
 */
export function isTaskBeingChanged(queryClient: QueryClient, { queryKey: [url] }: Query): boolean {
  const predicate = ({ options, state }: Mutation) =>
    (state.context as { isAnswered?: boolean } | undefined)?.isAnswered !== true &&
    (options.mutationKey?.includes(url) === true ||
      (state.variables as { card?: unknown } | undefined)?.card === url);
  return queryClient.isMutating({ predicate }) > 0;
}
