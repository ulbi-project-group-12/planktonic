import type { TaskResponse } from '@app/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { getTaskListQueryKey, useTaskCreate, useTaskList } from '@/shared/api';

export function useTasks(slug: string, key: string) {
  return useTaskList(slug, key);
}

/**
 * A created task joins the project list through invalidation (the create-channel convention):
 * the next fetch returns it in its server position.
 */
export function useCreateTask(slug: string, key: string) {
  const queryClient = useQueryClient();
  return useTaskCreate({
    mutation: {
      onSuccess: () => queryClient.invalidateQueries({ queryKey: getTaskListQueryKey(slug, key) }),
    },
  });
}

/** The task row the temporary project list displays. */
export type TaskSummary = TaskResponse;
