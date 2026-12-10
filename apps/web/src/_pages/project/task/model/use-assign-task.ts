import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  type TaskPerson,
  type TaskResponse,
  TaskVersionConflictResponseSchema,
} from '@app/contracts';
import { taskKeys } from '@/entities/task';
import { isApiError, taskUpdate } from '@/shared/api';

interface AssignVariables {
  /** The person to assign, `null` to unassign. */
  assignee: TaskPerson | null;
  /** The version the card was read at: a stale one answers 409. */
  version: number;
}

interface AssignContext {
  previous: TaskResponse | undefined;
}

/**
 * Assign or unassign the task (UL-278) through `PATCH` with the card's `version`. The card shows
 * the new person at once and rolls back if the server refuses; a 409 replaces the card with the
 * server's current task, so «Retry» goes out against the fresh version. The success answer is
 * the canonical card state, and the list is refetched because it shows the assignee too.
 */
export function useAssignTask(slug: string, key: string, taskKey: string) {
  const queryClient = useQueryClient();
  const detailKey = taskKeys.detail(slug, key, taskKey);

  return useMutation<TaskResponse, unknown, AssignVariables, AssignContext>({
    mutationFn: ({ assignee, version }) =>
      taskUpdate(slug, key, taskKey, { version, assigneeId: assignee?.id ?? null }),
    onMutate: async ({ assignee }) => {
      await queryClient.cancelQueries({ queryKey: detailKey });
      const previous = queryClient.getQueryData<TaskResponse>(detailKey);
      if (previous !== undefined) {
        queryClient.setQueryData<TaskResponse>(detailKey, { ...previous, assignee });
      }
      return { previous };
    },
    onSuccess: (task) => {
      queryClient.setQueryData(detailKey, task);
    },
    onError: (error, _variables, context) => {
      const conflict =
        isApiError(error) && error.status === 409
          ? TaskVersionConflictResponseSchema.safeParse(error.body)
          : undefined;
      if (conflict?.success) {
        queryClient.setQueryData(detailKey, conflict.data.task);
      } else if (context?.previous !== undefined) {
        queryClient.setQueryData(detailKey, context.previous);
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: taskKeys.list(slug, key) }),
  });
}
