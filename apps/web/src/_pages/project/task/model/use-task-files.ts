import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TaskFile, TaskResponse } from '@app/contracts';
import { taskKeys } from '@/entities/task';
import { taskFilesAttach, taskFilesDetach } from '@/shared/api';

interface UseTaskFilesOptions {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
}

/** The files of a cached task, with an empty list for an answer cached before UL-286. */
function filesOf(task: TaskResponse): TaskFile[] {
  return task.files ?? [];
}

/**
 * The file changes of the task card (UL-286), simpler than the checklist's: an attach is never
 * optimistic, because the upload row above the list already shows the file coming, and the
 * server's answer carries everything the list row needs; a detach shows at once and a failure
 * reads the task again, like the field edits do.
 */
export function useTaskFiles({ workspaceSlug, projectKey, taskKey }: UseTaskFilesOptions) {
  const queryClient = useQueryClient();
  const detailKey = taskKeys.detail(workspaceSlug, projectKey, taskKey);

  const updateFiles = (next: (files: TaskFile[]) => TaskFile[]) => {
    queryClient.setQueryData<TaskResponse>(detailKey, (task) =>
      task === undefined ? task : { ...task, files: next(filesOf(task)) },
    );
  };

  const attachMutation = useMutation({
    mutationFn: (fileId: string) => taskFilesAttach(workspaceSlug, projectKey, taskKey, { fileId }),
    onSuccess: (file) => {
      // A repeated attach answers the same row: it must not land in the list twice.
      updateFiles((files) =>
        files.some((item) => item.id === file.id) ? files : [...files, file],
      );
    },
  });

  const detachMutation = useMutation({
    mutationFn: (fileId: string) => taskFilesDetach(workspaceSlug, projectKey, taskKey, fileId),
    onMutate: (fileId) => {
      updateFiles((files) => files.filter((item) => item.id !== fileId));
    },
    onError: () => {
      // The card shows the server's truth again; the row comes back if the detach never happened.
      void queryClient.invalidateQueries({ queryKey: detailKey });
    },
  });

  return {
    attach: attachMutation.mutate,
    detach: detachMutation.mutate,
    attachError: attachMutation.error,
    detachError: detachMutation.error,
  };
}
