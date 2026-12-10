'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import {
  type TaskResponse,
  TaskVersionConflictResponseSchema,
  type UpdateTaskRequest,
} from '@app/contracts';
import { taskKeys } from '@/entities/task';
import { hasApiStatus, isApiError, useTaskUpdate } from '@/shared/api';
import { toast } from '@/shared/ui/toast';

/** The fields to change; a `version` passed along is ignored — the card's current one is sent. */
type FieldPatch = Omit<UpdateTaskRequest, 'version'> & { version?: number };

/**
 * One-field edit of the task card (UL-279), sent with the version the card shows. The card
 * changes at once and rolls back on failure; a 409 replaces the card with the current task the
 * server sent, so the next edit is made against what is really stored. The failure toast offers
 * «Try again», which re-sends the same change on top of the fresh version.
 *
 * TODO(UL-277): replace with the shared field-mutation hook once it lands.
 */
export function useTaskFieldPatch(workspaceSlug: string, projectKey: string, taskKey: string) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const queryClient = useQueryClient();
  const detailKey = taskKeys.detail(workspaceSlug, projectKey, taskKey);

  const mutation = useTaskUpdate<unknown, { previous: TaskResponse | undefined }>({
    mutation: {
      onMutate: async ({ data }) => {
        await queryClient.cancelQueries({ queryKey: detailKey });
        const previous = queryClient.getQueryData<TaskResponse>(detailKey);
        if (previous) {
          queryClient.setQueryData<TaskResponse>(detailKey, {
            ...previous,
            ...(data as FieldPatch),
            version: previous.version,
          });
        }
        return { previous };
      },
      onError: (error, { data }, context) => {
        const conflict = hasApiStatus(error, 409)
          ? TaskVersionConflictResponseSchema.safeParse(isApiError(error) ? error.body : null)
          : undefined;
        if (conflict?.success) {
          queryClient.setQueryData<TaskResponse>(detailKey, conflict.data.task);
        } else if (context?.previous) {
          queryClient.setQueryData<TaskResponse>(detailKey, context.previous);
        }
        toast({
          palette: 'danger',
          title: conflict?.success ? t('planning.conflict') : t('planning.failed'),
          action: {
            label: tCommon('actions.retry'),
            onClick: () => {
              patch(data);
            },
          },
        });
      },
      onSuccess: (task) => {
        queryClient.setQueryData<TaskResponse>(detailKey, task);
        void queryClient.invalidateQueries({
          queryKey: taskKeys.list(workspaceSlug, projectKey),
        });
      },
    },
  });

  function patch(fields: FieldPatch) {
    const current = queryClient.getQueryData<TaskResponse>(detailKey);
    if (!current) return;
    mutation.mutate({
      slug: workspaceSlug,
      key: projectKey,
      taskKey,
      data: { ...fields, version: current.version },
    });
  }

  return { patch, isPending: mutation.isPending };
}
