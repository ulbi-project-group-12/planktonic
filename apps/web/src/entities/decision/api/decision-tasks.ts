import { hashKey, type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import type { ListDecisionsResponse, TaskMention } from '@app/contracts';
import {
  assertNotedSession,
  decisionLinkTask,
  decisionUnlinkTask,
  getApiErrorCode,
  getDecisionListQueryKey,
  getSessionStamp,
  getTaskListDecisionsQueryKey,
  getTaskListQueryKey,
  noteSessionStamp,
  withinTime,
} from '@/shared/api';
import { isDecisionLinksRead, linkedTasksOf } from './linked-tasks';

export interface TaskLinkChange {
  change: 'link' | 'unlink';
  decisionId: string;
  taskKey: string;
  /** What the page knows of a task to link: without it the row waits for the answer. */
  task?: TaskMention | undefined;
}

/** The codes by which the server says that the reader has lost a side of the link. */
const LOST_ACCESS = new Set([
  'project.not_found',
  'decision.write_forbidden',
  'task.read_forbidden',
]);

const CHANGE_TIMEOUT_MS = 30_000;

interface Sent {
  session: string;
  added?: boolean;
  removed?: { task: TaskMention; at: number } | undefined;
  /** Follows the log from the change on the screen to its answer. */
  reads?: ReturnType<typeof watchReads>;
}

/** Whether an answer of the server replaced the log since the call; a write of the page is none. */
function watchReads(queryClient: QueryClient, queryKey: readonly unknown[]) {
  const queryHash = hashKey(queryKey);
  let seen = false;
  const stop = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.query.queryHash !== queryHash) return;
    if (event.action.type === 'success' && !event.action.manual) seen = true;
  });
  return { stop, wasRead: () => seen };
}

/** The log with the tasks of one decision rewritten; nothing when there is no log. */
function writeTasks(
  queryClient: QueryClient,
  slug: string,
  key: string,
  decisionId: string,
  change: (tasks: TaskMention[]) => TaskMention[],
): void {
  queryClient.setQueryData<ListDecisionsResponse>(getDecisionListQueryKey(slug, key), (log) =>
    log?.map((decision) =>
      decision.id === decisionId
        ? { ...decision, tasks: change(linkedTasksOf(decision)) }
        : decision,
    ),
  );
}

/**
 * Takes everything read of the links of a project, and the task titles offered for a new one, out
 * of the screen and the cache, and asks again (UL-380): the next answer says what may be seen.
 */
export function forgetDecisionLinks(queryClient: QueryClient, slug: string, key: string): void {
  const [tasksUrl] = getTaskListQueryKey(slug, key);
  void queryClient.resetQueries({
    predicate: (query) =>
      isDecisionLinksRead(query, { workspaceSlug: slug, projectKey: key }) ||
      query.queryKey[0] === tasksUrl,
  });
}

interface UseDecisionTaskChangeOptions {
  onDone: (change: TaskLinkChange) => void;
  onFailed: (error: unknown, change: TaskLinkChange) => void;
}

/**
 * Links a task to a decision or takes the link away (UL-380). The row comes or goes at once and
 * comes back on a failure; the log and the card of that task are read again after any answer, a
 * lost one too. A refusal of access takes the titles out instead. An answer of an ended session
 * touches nothing.
 */
export function useDecisionTaskChange(
  slug: string,
  key: string,
  { onDone, onFailed }: UseDecisionTaskChangeOptions,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (variables: TaskLinkChange) => {
      assertNotedSession(variables);
      const send = variables.change === 'link' ? decisionLinkTask : decisionUnlinkTask;
      return withinTime(CHANGE_TIMEOUT_MS, (signal) =>
        send(slug, key, variables.decisionId, variables.taskKey, { signal }),
      );
    },
    onMutate: async (variables): Promise<Sent> => {
      const session = noteSessionStamp(variables);
      const listKey = getDecisionListQueryKey(slug, key);
      // A read on its way was asked before the change: its answer would take the change back.
      await queryClient.cancelQueries({ queryKey: listKey });
      if (session !== getSessionStamp()) return { session };
      const { change, decisionId, taskKey, task } = variables;
      const shown = queryClient
        .getQueryData<ListDecisionsResponse>(listKey)
        ?.find((decision) => decision.id === decisionId);
      const tasks = shown ? linkedTasksOf(shown) : [];
      const at = tasks.findIndex((linked) => linked.key === taskKey);
      if (change === 'link') {
        if (at >= 0 || !task) return { session };
        writeTasks(queryClient, slug, key, decisionId, (now) => [...now, task]);
        return { session, added: true, reads: watchReads(queryClient, listKey) };
      }
      const removed = tasks[at];
      writeTasks(queryClient, slug, key, decisionId, (now) =>
        now.filter((linked) => linked.key !== taskKey),
      );
      return {
        session,
        removed: removed && { task: removed, at },
        reads: watchReads(queryClient, listKey),
      };
    },
    onSuccess: async (decision, variables, sent) => {
      if (sent.session !== getSessionStamp()) return;
      await queryClient.cancelQueries({ queryKey: getDecisionListQueryKey(slug, key) });
      if (sent.session !== getSessionStamp()) return;
      writeTasks(queryClient, slug, key, variables.decisionId, () => linkedTasksOf(decision));
      onDone(variables);
    },
    onError: (error, variables, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      const code = getApiErrorCode(error)?.code;
      if (code !== undefined && LOST_ACCESS.has(code)) {
        forgetDecisionLinks(queryClient, slug, key);
      } else {
        const { decisionId, taskKey } = variables;
        // A read since the change says what is stored: the old list would only undo it.
        const isOld = sent.reads?.wasRead() === true;
        const added = !isOld && sent.added;
        const removed = isOld ? undefined : sent.removed;
        if (added) {
          writeTasks(queryClient, slug, key, decisionId, (now) =>
            now.filter((linked) => linked.key !== taskKey),
          );
        }
        if (removed) {
          writeTasks(queryClient, slug, key, decisionId, (now) =>
            now.some((linked) => linked.key === taskKey)
              ? now
              : [...now.slice(0, removed.at), removed.task, ...now.slice(removed.at)],
          );
        }
      }
      onFailed(error, variables);
    },
    onSettled: (_decision, _error, { taskKey }, sent) => {
      sent?.reads?.stop();
      if (sent?.session !== getSessionStamp()) return;
      void queryClient.invalidateQueries({ queryKey: getDecisionListQueryKey(slug, key) });
      void queryClient.invalidateQueries({
        queryKey: getTaskListDecisionsQueryKey(slug, key, taskKey),
      });
    },
  });
}
