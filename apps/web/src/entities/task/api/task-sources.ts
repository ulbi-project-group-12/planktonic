import type { Query, QueryClient } from '@tanstack/react-query';
import type { ListTaskLinkedMessagesResponse, TaskResponse } from '@app/contracts';
import { withoutChannels } from '../model/source-access';

const TASK_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/tasks\/[A-Z][A-Z0-9]*-\d+$/;
const LINKED_MESSAGES_KEY =
  /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/tasks\/[^/]+\/linked-messages$/;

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
 * leaves them as they are until the answer: nothing says yet that the message may not be read.
 */
export function refreshTaskSources(
  queryClient: QueryClient,
  channelIds: readonly string[],
): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: ({ queryKey: [key], state }) => {
      const task = state.data as TaskResponse | undefined;
      if (typeof key !== 'string' || !TASK_KEY.test(key) || !task) return false;
      return withoutChannels(task, channelIds) !== task;
    },
    refetchType: 'all',
  });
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
    if (changed !== data) queryClient.setQueryData(query.queryKey, changed);
    else if (query.state.fetchStatus === 'idle') continue;
    affected.add(query);
  }
  const predicate = (query: Query) => affected.has(query);
  await queryClient.cancelQueries({ predicate });
  await queryClient.invalidateQueries({ predicate });
}
