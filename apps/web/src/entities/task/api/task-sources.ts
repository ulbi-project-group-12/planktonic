import { useCallback, useSyncExternalStore } from 'react';
import {
  hashKey,
  notifyManager,
  type Query,
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from '@tanstack/react-query';
import type { ListTaskLinkedMessagesResponse, TaskResponse } from '@app/contracts';
import { withoutChannels } from '../model/source-access';

const TASK_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/tasks\/[A-Z][A-Z0-9]*-\d+$/;
const LINKED_MESSAGES_KEY =
  /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/tasks\/[^/]+\/linked-messages$/;

/** The tasks whose source was taken off here, until a read of the task has told what may be seen. */
const unconfirmed = new WeakSet<Query>();

/** A read of the task has brought what the reader may see now. */
export function confirmTaskSource(queryClient: QueryClient, queryKey: QueryKey): void {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (query) unconfirmed.delete(query);
}

/**
 * Whether the source of a task is hidden only because it was taken off here: the read that should
 * have said whether it may be seen has failed. False while the first such read is on its way.
 */
export function useIsTaskSourceUnconfirmed(queryKey: QueryKey): boolean {
  const cache = useQueryClient().getQueryCache();
  const queryHash = hashKey(queryKey);
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => cache.subscribe(notifyManager.batchCalls(onChange)),
      [cache],
    ),
    () => {
      const query = cache.get(queryHash);
      if (!query || !unconfirmed.has(query)) return false;
      return query.state.status === 'error' || query.state.fetchStatus === 'idle';
    },
    () => false,
  );
}

/**
 * Takes the messages of the lost channels (lower-case ids) off the task cards at once, then reads
 * those cards again (UL-884): the source message goes as the server would hide it, a linked message
 * goes with its row. The rewrite is before the cancel: a cancelled read goes back to the data last
 * set by hand, so neither it nor its late answer brings the ids back. A card with nothing of these
 * channels is left alone, unless it is being read: that answer may predate the loss.
 */
export function dropTaskSources(
  queryClient: QueryClient,
  channelIds: readonly string[],
): Promise<void> {
  return Promise.all([
    rewrite<TaskResponse>(queryClient, TASK_KEY, (task) => withoutChannels(task, channelIds)),
    rewrite<ListTaskLinkedMessagesResponse>(queryClient, LINKED_MESSAGES_KEY, (links) => {
      const kept = links.filter(({ channelId }) => !channelIds.includes(channelId.toLowerCase()));
      return kept.length === links.length ? links : kept;
    }),
  ]).then(() => undefined);
}

/**
 * Reads the task cards with a message of these channels (lower-case ids) again, closed ones too, and
 * leaves them as they are until the answer: nothing says yet that the message may not be read. A task
 * that is being read is asked for anew: that answer may predate the loss.
 */
export async function refreshTaskSources(
  queryClient: QueryClient,
  channelIds: readonly string[],
): Promise<void> {
  const isAffected = ({ queryKey: [key], state }: Query) => {
    if (typeof key !== 'string' || !TASK_KEY.test(key)) return false;
    const task = state.data as TaskResponse | undefined;
    return state.fetchStatus !== 'idle' || (task && withoutChannels(task, channelIds) !== task);
  };
  const affected = new Set(queryClient.getQueryCache().getAll().filter(isAffected));
  const predicate = (query: Query) => affected.has(query);
  // By hand: an invalidation alone joins a first read that is on its way.
  await queryClient.cancelQueries({ predicate });
  await queryClient.invalidateQueries({ predicate, refetchType: 'all' });
}

/** `change` returns the same data when it has nothing to take out. */
async function rewrite<Data>(
  queryClient: QueryClient,
  pattern: RegExp,
  change: (data: Data) => Data,
): Promise<void> {
  const affected = new Set<Query>();
  for (const query of queryClient.getQueryCache().getAll()) {
    const [key] = query.queryKey;
    if (typeof key !== 'string' || !pattern.test(key)) continue;
    const data = query.state.data as Data | undefined;
    const changed = data && change(data);
    if (changed !== data) {
      if (pattern === TASK_KEY) unconfirmed.add(query);
      queryClient.setQueryData(query.queryKey, changed);
    } else if (query.state.fetchStatus === 'idle') continue;
    affected.add(query);
  }
  const predicate = (query: Query) => affected.has(query);
  await queryClient.cancelQueries({ predicate });
  await queryClient.invalidateQueries({ predicate });
}
