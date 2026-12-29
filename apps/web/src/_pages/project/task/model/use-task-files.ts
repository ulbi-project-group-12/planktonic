import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import type { TaskFile, TaskResponse } from '@app/contracts';
import { taskKeys } from '@/entities/task';
import {
  assertSessionStamp,
  getSessionStamp,
  isApiError,
  taskFilesAttach,
  taskFilesDetach,
} from '@/shared/api';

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

  // Every file seen on the card, in its order: a row put back finds its place by it, also while others
  // are being detached.
  const orderRef = useRef<string[]>([]);

  const updateFiles = (next: (files: TaskFile[]) => TaskFile[]) => {
    queryClient.setQueryData<TaskResponse>(detailKey, (task) =>
      task === undefined ? task : { ...task, files: next(filesOf(task)) },
    );
  };

  // A detail GET already in flight must not land after these writes: its snapshot predates them
  // and would bring the detached row back or drop the just attached one. Cancelling it before
  // touching the cache leaves the invalidation on settling to refill the truth.
  const attachMutation = useMutation({
    mutationFn: ({ fileId, session }: { fileId: string; session: string }) => {
      // A retry after a sign-out would be sent as whoever signed in meanwhile.
      assertSessionStamp(session);
      return taskFilesAttach(workspaceSlug, projectKey, taskKey, { fileId });
    },
    // Not the client's `always`: nobody presses anything here. The upload attaches itself and its row
    // goes away after a failure too, so a file uploaded just before the network was lost would belong
    // to nothing. It waits for the network instead.
    networkMode: 'online',
    // An attach is idempotent on the server (a repeat answers the stored row), so a dropped
    // connection or a 5xx is worth retrying — the answer may have been lost after the commit;
    // a 4xx is a verdict and never changes on a retry.
    retry: (failureCount, error) => failureCount < 2 && !(isApiError(error) && error.status < 500),
    onSuccess: async (file) => {
      await queryClient.cancelQueries({ queryKey: detailKey });
      // A repeated attach answers the same row: it must not land in the list twice.
      updateFiles((files) =>
        files.some((item) => item.id === file.id) ? files : [...files, file],
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: detailKey });
    },
  });

  const detachMutation = useMutation({
    mutationFn: ({ fileId, session }: { fileId: string; session: string }) => {
      // The session may have ended while `onMutate` waited.
      assertSessionStamp(session);
      return taskFilesDetach(workspaceSlug, projectKey, taskKey, fileId);
    },
    onMutate: async ({ fileId, session }) => {
      await queryClient.cancelQueries({ queryKey: detailKey });
      if (session !== getSessionStamp()) return undefined;
      const files = queryClient.getQueryData<TaskResponse>(detailKey)?.files ?? [];
      updateFiles((current) => current.filter((item) => item.id !== fileId));
      const order = orderRef.current;
      order.push(...files.map((item) => item.id).filter((id) => !order.includes(id)));
      return files.find((item) => item.id === fileId);
    },
    // No answer from the server: the row is back at once, for the read below waits for the network.
    onError: (error, { session }, detached) => {
      if (!detached || session !== getSessionStamp() || isApiError(error)) return;
      const order = orderRef.current;
      const before = order.slice(0, order.indexOf(detached.id));
      updateFiles((files) => {
        // A read may have brought it back already.
        if (files.some((item) => item.id === detached.id)) return files;
        const index = files.findLastIndex((item) => before.includes(item.id)) + 1;
        return files.toSpliced(index, 0, detached);
      });
    },
    // Success or failure, the card rereads the server: the row stays gone when the commit
    // happened and comes back when the detach never did.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: detailKey });
    },
  });

  return {
    attach: (fileId: string) => attachMutation.mutateAsync({ fileId, session: getSessionStamp() }),
    detach: (fileId: string) => {
      detachMutation.mutate({ fileId, session: getSessionStamp() });
    },
    attachError: attachMutation.error,
    detachError: detachMutation.error,
  };
}
