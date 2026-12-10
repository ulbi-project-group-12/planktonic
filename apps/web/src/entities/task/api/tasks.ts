import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  type BoardColumn,
  type TaskResponse,
  TaskVersionConflictResponseSchema,
} from '@app/contracts';
import {
  getTaskGetByKeyQueryKey,
  getTaskListQueryKey,
  isApiError,
  taskUpdate,
  useBoardColumnList,
  useTaskCreate,
  useTaskGetByKey,
  useTaskList,
} from '@/shared/api';

/** Generated query keys, under the entity's names for cache work outside hooks. */
export const taskKeys = {
  list: getTaskListQueryKey,
  detail: getTaskGetByKeyQueryKey,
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
      onSuccess: (_task, variables) =>
        queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, variables.key) }),
    },
  });
}

export function useCreateTask(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useTaskCreate({
    mutation: {
      onSuccess: () => queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, key) }),
    },
  });
}

/** The board columns of a project (UL-280): the statuses a task of it can take. */
export function useBoardColumns(slug: string, key: string) {
  return useBoardColumnList(slug, key);
}

/** The current task a 409 answer carries, or `undefined` for any other failure. */
export function conflictTask(error: unknown): TaskResponse | undefined {
  if (!isApiError(error)) return undefined;
  const parsed = TaskVersionConflictResponseSchema.safeParse(error.body);
  return parsed.success ? parsed.data.task : undefined;
}

/**
 * Moves a task to another column of its project from the card (UL-280). The card shows the
 * new status at once and rolls back when the api refuses; a 409 replaces the card with the
 * task the api sent, so a retry goes out with the version the reader now sees. The project
 * list is invalidated either way: it shows the status too.
 */
export function useChangeTaskStatus(slug: string, key: string, taskKey: string) {
  const queryClient = useQueryClient();
  const detailKey = getTaskGetByKeyQueryKey(slug, key, taskKey);
  return useMutation({
    mutationFn: ({ column, version }: { column: BoardColumn; version: number }) =>
      taskUpdate(slug, key, taskKey, { version, columnId: column.id }),
    onMutate: async ({ column }) => {
      await queryClient.cancelQueries({ queryKey: detailKey });
      const previous = queryClient.getQueryData<TaskResponse>(detailKey);
      if (previous) {
        queryClient.setQueryData<TaskResponse>(detailKey, {
          ...previous,
          status: column.category,
          column,
        });
      }
      return { previous };
    },
    onError: (error, _variables, context) => {
      const current = conflictTask(error) ?? context?.previous;
      if (current) queryClient.setQueryData<TaskResponse>(detailKey, current);
    },
    onSuccess: (task) => {
      queryClient.setQueryData<TaskResponse>(detailKey, task);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, key) }),
  });
}
