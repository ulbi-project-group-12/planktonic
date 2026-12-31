import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { getSessionStamp, runCatchUp, taskGetByKey } from '@/shared/api';
import { boardView, listView, type TaskChange, type TaskView } from '../model/task-view';
import { isReadDelayed, refreshTaskQueryLater, takeOutAndRefresh } from './refresh-task-query';
import { isRefusal, taskKeys } from './tasks';

/** How many changed tasks are read at the same time. */
export const MAX_PARALLEL_TASK_READS = 4;
/** How many more may wait for their turn. Past that one whole read costs less than all of these. */
export const MAX_WAITING_TASK_READS = 20;

interface ProjectAddress {
  slug: string;
  projectKey: string;
}

/** A changed task to read: the newest version heard of, and those a `task:updated` has named. */
interface TaskRead extends ProjectAddress {
  taskKey: string;
  version: number;
  announced: Set<number>;
  /** Ends its part in the catch-up bookkeeping. */
  done: () => void;
}

interface ClientReads {
  /** The session the events were heard in: no other one sends or shows these reads. */
  session: string;
  reads: Map<string, TaskRead>;
  waiting: TaskRead[];
  running: number;
}

/** A task key names its project. */
const readId = ({ slug, taskKey }: Pick<TaskRead, 'slug' | 'taskKey'>) => `${slug}/${taskKey}`;

const readsByClient = new WeakMap<QueryClient, ClientReads>();

function readsOf(queryClient: QueryClient): ClientReads {
  const session = getSessionStamp();
  const known = readsByClient.get(queryClient);
  if (known?.session === session) return known;
  const created: ClientReads = { session, reads: new Map(), waiting: [], running: 0 };
  readsByClient.set(queryClient, created);
  return created;
}

interface CachedView {
  queryKey: QueryKey;
  query: Query;
  view: TaskView<unknown>;
}

/** The loaded list and board of a project; `boardOnly` for what the list does not show. */
function cachedViews(
  queryClient: QueryClient,
  { slug, projectKey }: ProjectAddress,
  boardOnly = false,
): CachedView[] {
  const board = { queryKey: taskKeys.board(slug, projectKey), view: boardView };
  const list = { queryKey: taskKeys.list(slug, projectKey), view: listView };
  return (boardOnly ? [board] : [board, list]).flatMap(({ queryKey, view }) => {
    const query = queryClient.getQueryCache().find({ queryKey });
    return query ? [{ queryKey, query, view: view as TaskView<unknown> }] : [];
  });
}

/** What the data of a loaded query needs. One that is loading or has failed has to be read whole. */
function needOf({ query, view }: CachedView, change: TaskChange) {
  const { data, status } = query.state;
  return data !== undefined && status === 'success' ? view.need(data, change) : 'whole';
}

/** Whether somebody looks at a view that the task alone brings up to date. */
function isTaskEnough(cached: CachedView, change: TaskChange): boolean {
  return (
    cached.query.isActive() && !isReadDelayed(cached.query) && needOf(cached, change) === 'task'
  );
}

/** Has the view read whole for this change, unless it shows the change by then. */
function readWholeLater(
  queryClient: QueryClient,
  { queryKey, view }: CachedView,
  change: TaskChange,
): void {
  refreshTaskQueryLater(queryClient, queryKey, (data) => view.need(data, change) === 'nothing');
}

/** Whatever the read of the task has not brought up to date is read whole. */
function settle(queryClient: QueryClient, read: TaskRead): void {
  const { taskKey, version } = read;
  for (const cached of cachedViews(queryClient, read)) {
    if (needOf(cached, { taskKey, version }) === 'nothing') continue;
    readWholeLater(queryClient, cached, { taskKey, version });
  }
}

/**
 * Writes changed tasks into a loaded query. They say nothing about the rest of it, so they make it no
 * fresher: a query that has to be read again stays stale. Not `query.setState`: a cancelled read
 * would undo it.
 */
export function writeTasks(queryClient: QueryClient, query: Query, data: unknown): void {
  const { isInvalidated, fetchStatus, dataUpdatedAt } = query.state;
  const readAgain = isInvalidated || fetchStatus !== 'idle';
  queryClient.setQueryData(query.queryKey, data, { updatedAt: readAgain ? 0 : dataUpdatedAt });
}

/**
 * The server refused the task: it leaves the list and the board at once, and only a read asked from
 * now on may show it again. That read does not wait: the refusal concerns this person alone. A
 * closed card of the task goes too; an open one asks for itself.
 */
function dropTask(queryClient: QueryClient, read: TaskRead): void {
  const { slug, projectKey, taskKey } = read;
  const [taskUrl] = taskKeys.detail(slug, projectKey, taskKey);
  queryClient.removeQueries({
    type: 'inactive',
    predicate: ({ queryKey: [url] }) =>
      typeof url === 'string' && (url === taskUrl || url.startsWith(`${taskUrl}/`)),
  });
  for (const { queryKey, view } of cachedViews(queryClient, read)) {
    void runCatchUp(() =>
      takeOutAndRefresh(queryClient, queryKey, (data) => view.without(data, taskKey)),
    );
  }
}

/**
 * Reads the task until it has every change heard of. Without an answer, or with one that is not
 * enough, the list and the board are read whole, once.
 */
async function readTask(
  queryClient: QueryClient,
  { session, reads }: ClientReads,
  read: TaskRead,
): Promise<void> {
  const { slug, projectKey, taskKey } = read;
  const isCurrent = () => session === getSessionStamp();
  try {
    while (
      isCurrent() &&
      cachedViews(queryClient, read).some((cached) =>
        isTaskEnough(cached, { taskKey, version: read.version }),
      )
    ) {
      const asked = read.version;
      let task;
      try {
        task = await taskGetByKey(slug, projectKey, taskKey);
      } catch (error) {
        if (!isCurrent()) return;
        if (isRefusal(error)) {
          dropTask(queryClient, read);
          return;
        }
        break;
      }
      if (!isCurrent()) return;
      for (const { query, view } of cachedViews(queryClient, read)) {
        const { data, status } = query.state;
        // Nothing is written over a refusal or into an emptied query: only its own read fills it.
        if (data === undefined || status !== 'success') continue;
        const patched = view.patch(data, task, read.announced.has(task.version));
        if (patched !== undefined && patched !== data) writeTasks(queryClient, query, patched);
      }
      // Asked again only for a change heard since: the answer has all the earlier ones.
      if (read.version === asked) break;
    }
    if (isCurrent()) settle(queryClient, read);
  } finally {
    // Before any await: a change heard from here on starts a new read instead of joining this one.
    reads.delete(readId(read));
  }
}

function startReads(queryClient: QueryClient, reads: ClientReads): void {
  while (reads.running < MAX_PARALLEL_TASK_READS) {
    const read = reads.waiting.shift();
    if (!read) return;
    reads.running += 1;
    void readTask(queryClient, reads, read).finally(() => {
      reads.running -= 1;
      // The next one first: a catch-up must not look finished between the two.
      startReads(queryClient, reads);
      read.done();
    });
  }
}

/**
 * Brings the open list and board up to date after a change of one task (UL-909): the task alone is
 * read, once for both, and written into them. They are read whole, after a random wait, only when
 * that is not enough: a card without a known place, a missed version, a failed read, or too many
 * tasks at a time. A list or board nobody looks at is marked stale.
 *
 * `isAnnounced`: the change came as `task:updated`, which a move inside a column does not send.
 * `boardOnly`: only the board shows this change.
 */
export function followTaskChange(
  queryClient: QueryClient,
  address: ProjectAddress,
  change: TaskChange,
  { isAnnounced, boardOnly }: { isAnnounced: boolean; boardOnly: boolean },
): void {
  const { slug, projectKey } = address;
  const { taskKey, version } = change;
  let isTaskNeeded = false;
  for (const cached of cachedViews(queryClient, address, boardOnly)) {
    if (needOf(cached, change) === 'nothing') continue;
    if (isTaskEnough(cached, change)) isTaskNeeded = true;
    else readWholeLater(queryClient, cached, change);
  }
  if (!isTaskNeeded) return;

  const reads = readsOf(queryClient);
  const id = readId({ slug, taskKey });
  const known = reads.reads.get(id);
  if (known) {
    known.version = Math.max(known.version, version);
    if (isAnnounced) known.announced.add(version);
    return;
  }
  const read: TaskRead = {
    slug,
    projectKey,
    taskKey,
    version,
    announced: new Set(isAnnounced ? [version] : []),
    done: () => undefined,
  };
  reads.reads.set(id, read);
  reads.waiting.push(read);
  // From the first moment in the queue: until the answer the screen is behind.
  void runCatchUp(
    () =>
      new Promise((resolve) => {
        read.done = resolve;
      }),
  );
  startReads(queryClient, reads);
  if (reads.waiting.length <= MAX_WAITING_TASK_READS) return;
  for (const given of reads.waiting.splice(0)) {
    reads.reads.delete(readId(given));
    settle(queryClient, given);
    given.done();
  }
}
