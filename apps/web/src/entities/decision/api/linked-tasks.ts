import {
  hashKey,
  notifyManager,
  type Query,
  type QueryClient,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import type { ListDecisionsResponse, TaskMention } from '@app/contracts';
import { getDecisionListQueryKey } from '@/shared/api';

/**
 * What ties decisions to tasks is cached in two places (UL-380): the decision log of a project
 * carries the titles of its linked tasks, and a task card reads the titles of its decisions. Both
 * may name what the reader has lost since the read, and nothing tells them of it while the socket
 * is down.
 */
const LOG_KEY = /^\/api\/workspaces\/([^/]+)\/projects\/([^/]+)\/decisions$/;
const OF_TASK_KEY = /^\/api\/workspaces\/([^/]+)\/projects\/([^/]+)\/tasks\/[^/]+\/decisions$/;

/** How long the titles on screen may wait for the read that follows a connect (as UL-1113). */
export const CONFIRM_LINKS_LIMIT_MS = 2_000;

/**
 * The linked tasks of a decision. An api of before UL-380 sends none, and the new web may meet it
 * while a deploy is going on.
 */
export function linkedTasksOf(decision: object): TaskMention[] {
  return (decision as { tasks?: TaskMention[] }).tasks ?? [];
}

interface Project {
  workspaceSlug: string;
  projectKey: string;
}

/** Whether the query holds links, of this project when one is given. */
export function isDecisionLinksRead(query: Query, project?: Project): boolean {
  const [key] = query.queryKey;
  if (typeof key !== 'string') return false;
  const match = LOG_KEY.exec(key) ?? OF_TASK_KEY.exec(key);
  return (
    match !== null &&
    (project === undefined ||
      (match[1] === project.workspaceSlug && match[2] === project.projectKey))
  );
}

/** Takes the linked titles out: the task titles of a log, or the whole list of a task card. */
function strip(query: Query): void {
  const { data, error } = query.state;
  if (data === undefined) return;
  const [key] = query.queryKey;
  if (!LOG_KEY.test(String(key))) {
    query.setState({ data: undefined, status: error ? 'error' : 'pending' });
    return;
  }
  if (!Array.isArray(data)) return;
  const log = data as ListDecisionsResponse;
  if (!log.some((decision) => linkedTasksOf(decision).length > 0)) return;
  query.setState({ data: log.map((decision) => ({ ...decision, tasks: [] })) });
}

/**
 * The number of the connect whose read the titles on screen wait for, or `dropped`: taken out
 * until a read succeeds.
 */
type Doubt = number | 'dropped';

let connects = 0;

/**
 * Takes the titles of a query out and tells its subscribers, also when the cache held none: a
 * block may still show the title of a row removed from it.
 */
function drop(map: WeakMap<Query, Doubt>, query: Query): void {
  map.set(query, 'dropped');
  strip(query);
  query.setState({});
}

const doubts = new WeakMap<QueryClient, WeakMap<Query, Doubt>>();

/**
 * The doubts of this client. As in `keepRefusedDataOut`, one removal is not enough: a cancelled
 * read restores the state saved for it, and a rollback of a change writes the titles back. So every
 * later update is checked, until a read asked after the doubt succeeds. The subscription goes with
 * the client.
 */
function doubtsOf(queryClient: QueryClient): WeakMap<Query, Doubt> {
  const known = doubts.get(queryClient);
  if (known) return known;
  const map = new WeakMap<Query, Doubt>();
  doubts.set(queryClient, map);
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const query = event.query as Query;
    if (!map.has(query)) return;
    const action = event.action as { type: string; manual?: boolean };
    // A value written by the page itself is no answer of the server.
    if (action.type === 'success' && !action.manual) {
      map.delete(query);
      return;
    }
    if (action.type === 'error') map.set(query, 'dropped');
    if (map.get(query) === 'dropped') strip(query);
  });
  return map;
}

/**
 * A connect after events may have been missed: the cached titles stay while they are read again,
 * for {@link CONFIRM_LINKS_LIMIT_MS} at most, and leave when that read fails. Call it before the
 * reads in flight are cancelled: none of their answers confirms anything.
 */
export function doubtDecisionLinks(queryClient: QueryClient): void {
  const map = doubtsOf(queryClient);
  const queries = queryClient.getQueryCache().findAll({ predicate: (q) => isDecisionLinksRead(q) });
  connects += 1;
  const connect = connects;
  // A doubt still open keeps its number: its limit does not start again.
  for (const query of queries) if (!map.has(query)) map.set(query, connect);
  setTimeout(() => {
    for (const query of queries) {
      // One confirmed since and doubted again has the later connect's number, and its limit.
      if (map.get(query) !== connect) continue;
      drop(map, query);
    }
  }, CONFIRM_LINKS_LIMIT_MS);
}

/** The reader has lost the project: its linked titles go at once, until a read succeeds. */
export function dropDecisionLinksOfProject(queryClient: QueryClient, project: Project): void {
  const map = doubtsOf(queryClient);
  for (const query of queryClient
    .getQueryCache()
    .findAll({ predicate: (q) => isDecisionLinksRead(q, project) })) {
    drop(map, query);
  }
}

export type LinkedTasksState = 'shown' | 'checking' | 'failed';

/**
 * Whether the task titles of a project's log may be shown: not while they are taken out, and then
 * either the read is on its way or it has failed.
 */
export function useLinkedTasksState(slug: string, key: string): LinkedTasksState {
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();
  const queryHash = hashKey(getDecisionListQueryKey(slug, key));
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => cache.subscribe(notifyManager.batchCalls(onChange)),
      [cache],
    ),
    () => {
      const query = cache.get(queryHash);
      if (!query || doubts.get(queryClient)?.get(query) !== 'dropped') return 'shown';
      return query.state.fetchStatus === 'fetching' ? 'checking' : 'failed';
    },
    () => 'shown' as const,
  );
}
