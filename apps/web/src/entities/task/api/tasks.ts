import { useEffect } from 'react';
import { type Query, type QueryClient, type QueryKey, useQueryClient } from '@tanstack/react-query';
import type { BoardResponse } from '@app/contracts';
import {
  boardGet,
  getBoardColumnListQueryKey,
  getBoardGetQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskListEventsQueryKey,
  getTaskListMineQueryKey,
  getTaskListQueryKey,
  getTaskPullRequestsListQueryKey,
  hasApiStatus,
  taskGetByKey,
  useBoardColumnList,
  useBoardGet,
  useTaskCreate,
  useTaskGetByKey,
  useTaskList,
  useTaskListMine,
} from '@/shared/api';
import { keepNewerMoves } from '../model/apply-board-event';
import { forgetFailedSaves, forgetRefusedSaves } from './failed-task-saves';
import { forgetTaskCard, withPendingEdits } from './pending-task-edits';
import { taskMentionKeys } from './task-mentions';

/** Generated query keys, under the entity's names for cache work outside hooks. */
export const taskKeys = {
  list: getTaskListQueryKey,
  /** The "My work" list of a workspace (UL-310). */
  mine: getTaskListMineQueryKey,
  detail: getTaskGetByKeyQueryKey,
  /** The project board (UL-293): columns with their tasks in board order. */
  board: getBoardGetQueryKey,
  /** The board columns alone (UL-280). */
  boardColumns: getBoardColumnListQueryKey,
  /** Every loaded page of a task's history (UL-282): invalidate it after an edit. */
  events: (slug: string, key: string, taskKey: string) =>
    getTaskListEventsQueryKey(slug, key, taskKey),
  /** The pull requests linked to a task (UL-333). */
  pullRequests: getTaskPullRequestsListQueryKey,
};

export function useTasks(slug: string, key: string) {
  return useTaskList(slug, key);
}

/** Whether the server refused to show what was asked for: no access, or no such thing. */
export function isRefusal(error: unknown): boolean {
  return hasApiStatus(error, 403) || hasApiStatus(error, 404);
}

/**
 * Drops the loaded data of a query the server now refuses (403, 404): otherwise a later failure of
 * another kind would replace the refusal and bring the data back on screen, although no answer
 * since has said that the caller may still see it (UL-817). Only a successful read shows it again.
 * It runs once the refusal is the query's state, so no render sees a success without data.
 */
function useDropRefusedData(
  queryKey: QueryKey,
  { data, error }: { data: unknown; error: unknown },
) {
  const queryClient = useQueryClient();
  const holdsRefusedData = data !== undefined && isRefusal(error);
  useEffect(() => {
    if (!holdsRefusedData) return;
    const query = queryClient.getQueryCache().find({ queryKey });
    // The render can be older than the query: data read since then stays.
    if (query && isRefusal(query.state.error)) query.setState({ data: undefined });
  }, [holdsRefusedData, queryClient, queryKey]);
}

/**
 * The open tasks assigned to the caller across the projects of the workspace (UL-310): the
 * "My work" section. Grouping by project is the page's job — the server sends a flat list
 * ordered by project key and number. A refusal drops the loaded tasks.
 */
export function useMyTasks(slug: string) {
  const myTasks = useTaskListMine(slug);
  useDropRefusedData(taskKeys.mine(slug), myTasks);
  return myTasks;
}

/** The task queries being refreshed, and those a change reached while they were. */
const refreshing = new WeakMap<Query, Promise<void>>();
const changedMeanwhile = new WeakSet<Query>();

/**
 * Reads one task query again after a task changed. Events may come in long series (a removed
 * member's tasks, somebody sorting the backlog), so changes during a refresh share one more read
 * after it instead of starting a request each. A query nobody has loaded is left alone.
 */
export function refreshTaskQuery(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey });
  if (!query) return Promise.resolve();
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

/** Reads the workspace's "My work" list again: the events of every project land on it (UL-310). */
export function refreshMyTasks(queryClient: QueryClient, slug: string): Promise<void> {
  return refreshTaskQuery(queryClient, taskKeys.mine(slug));
}

/**
 * One task for its card. The task is read again at any moment (`task:updated` of somebody else's
 * edit, a reconnect), so an answer that predates a save in flight keeps the value being saved:
 * otherwise the card would flash the old title until the save is answered. A refusal drops the
 * loaded task.
 */
export function useTask(slug: string, key: string, taskKey: string) {
  const queryClient = useQueryClient();
  const detailKey = taskKeys.detail(slug, key, taskKey);
  const task = useTaskGetByKey(slug, key, taskKey, {
    query: {
      queryFn: async ({ signal }) => {
        try {
          const read = await taskGetByKey(slug, key, taskKey, { signal });
          forgetFailedSaves(queryClient, detailKey, read);
          return withPendingEdits(queryClient, detailKey, read);
        } catch (error) {
          // A refusal: nothing of the card may stay behind, the server task kept for a rollback
          // and the values that were not saved included.
          if (isRefusal(error)) {
            forgetTaskCard(queryClient, detailKey);
            forgetRefusedSaves(queryClient, detailKey);
          }
          throw error;
        }
      },
    },
  });
  useDropRefusedData(detailKey, task);
  return task;
}

/**
 * A created task joins the project list through invalidation (the create-channel convention):
 * the next fetch returns it in its server position.
 */
/**
 * Create a task in a project chosen at submit time (UL-283): unlike `useCreateTask`, the project
 * is not fixed when the hook is created — the mutation variables carry it, and exactly that
 * project's list is invalidated.
 */
export function useCreateTaskInProject(slug: string) {
  const queryClient = useQueryClient();
  return useTaskCreate({
    mutation: {
      // Offline the request must fail and say so, not wait in silence and leave later.
      networkMode: 'always',
      // Not awaited: the task exists, and a refetch that waits for the network would keep the
      // caller from hearing it.
      onSuccess: (_task, variables) => {
        void queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, variables.key) });
        void queryClient.invalidateQueries({ queryKey: getBoardGetQueryKey(slug, variables.key) });
        // A key mentioned before the task existed is cached as "no task" (UL-291).
        void queryClient.invalidateQueries({ queryKey: taskMentionKeys.all });
      },
    },
  });
}

export function useCreateTask(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useTaskCreate({
    mutation: {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, key) }),
          queryClient.invalidateQueries({ queryKey: getBoardGetQueryKey(slug, key) }),
          // A key mentioned before the task existed is cached as "no task" (UL-291).
          queryClient.invalidateQueries({ queryKey: taskMentionKeys.all }),
        ]);
      },
    },
  });
}

/** The board columns of a project (UL-280): the statuses a task of it can take. */
export function useBoardColumns(slug: string, key: string) {
  return useBoardColumnList(slug, key);
}

/**
 * The board of a project (UL-293): its columns and their tasks, both in board order. `task:moved`
 * events move cards on the loaded board, so an answer that predates one keeps the newer place of
 * the card (UL-299).
 */
export function useBoard(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useBoardGet(slug, key, {
    query: {
      queryFn: async ({ signal }) => {
        const read = await boardGet(slug, key, { signal });
        const shown = queryClient.getQueryData<BoardResponse>(taskKeys.board(slug, key));
        return keepNewerMoves(shown, read);
      },
    },
  });
}
