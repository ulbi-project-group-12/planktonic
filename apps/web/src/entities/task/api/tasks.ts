import { type Query, type QueryClient, useQueryClient } from '@tanstack/react-query';
import {
  getBoardGetQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskListEventsQueryKey,
  getTaskListMineQueryKey,
  getTaskListQueryKey,
  useBoardColumnList,
  useBoardGet,
  useTaskCreate,
  useTaskGetByKey,
  useTaskList,
  useTaskListMine,
} from '@/shared/api';
import { taskMentionKeys } from './task-mentions';

/** Generated query keys, under the entity's names for cache work outside hooks. */
export const taskKeys = {
  list: getTaskListQueryKey,
  /** The "My work" list of a workspace (UL-310). */
  mine: getTaskListMineQueryKey,
  detail: getTaskGetByKeyQueryKey,
  /** The project board (UL-293): columns with their tasks in board order. */
  board: getBoardGetQueryKey,
  /** Every loaded page of a task's history (UL-282): invalidate it after an edit. */
  events: (slug: string, key: string, taskKey: string) =>
    getTaskListEventsQueryKey(slug, key, taskKey),
};

export function useTasks(slug: string, key: string) {
  return useTaskList(slug, key);
}

/**
 * The open tasks assigned to the caller across the projects of the workspace (UL-310): the
 * "My work" section. Grouping by project is the page's job — the server sends a flat list
 * ordered by project key and number.
 */
export function useMyTasks(slug: string) {
  return useTaskListMine(slug);
}

/** The "My work" lists being refreshed, and those a change reached while they were. */
const refreshing = new WeakMap<Query, Promise<void>>();
const changedMeanwhile = new WeakSet<Query>();

/**
 * Reads the workspace's "My work" list again after a task changed (UL-310). The events of every
 * project land on this one list, and some come in long series (a removed member's tasks), so
 * changes during a refresh share one more read after it instead of starting a request each.
 */
export function refreshMyTasks(queryClient: QueryClient, slug: string): Promise<void> {
  const queryKey = taskKeys.mine(slug);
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

export function useTask(slug: string, key: string, taskKey: string) {
  return useTaskGetByKey(slug, key, taskKey);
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
      onSuccess: async (_task, variables) => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, variables.key) }),
          queryClient.invalidateQueries({ queryKey: getBoardGetQueryKey(slug, variables.key) }),
          // A key mentioned before the task existed is cached as "no task" (UL-291).
          queryClient.invalidateQueries({ queryKey: taskMentionKeys.all }),
        ]);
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

/** The board of a project (UL-293): its columns and their tasks, both in board order. */
export function useBoard(slug: string, key: string) {
  return useBoardGet(slug, key);
}
