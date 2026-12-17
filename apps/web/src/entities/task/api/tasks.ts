import { useQueryClient } from '@tanstack/react-query';
import {
  getBoardGetQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskListEventsQueryKey,
  getTaskListQueryKey,
  useBoardColumnList,
  useBoardGet,
  useTaskCreate,
  useTaskGetByKey,
  useTaskList,
} from '@/shared/api';
import { taskMentionKeys } from './task-mentions';

/** Generated query keys, under the entity's names for cache work outside hooks. */
export const taskKeys = {
  list: getTaskListQueryKey,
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
