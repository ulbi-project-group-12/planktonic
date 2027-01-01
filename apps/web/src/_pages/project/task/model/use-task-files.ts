import { hashKey, useMutation, useQueryClient } from '@tanstack/react-query';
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

const DETACH_KEY = ['task-files', 'detach'] as const;

type TaskAddress = readonly [workspaceSlug: string, projectKey: string, taskKey: string];

interface FileChange {
  task: TaskAddress;
  /** For `isTaskBeingChanged`. Not in the mutation key, which follows the last render. */
  card: string;
  fileId: string;
  session: string;
}

/** The files shown now, in their order, and each one missing from them right after its old neighbour. */
function orderWithHidden(known: readonly string[], files: readonly TaskFile[]): string[] {
  const order = files.map((file) => file.id);
  known.forEach((id, position) => {
    if (order.includes(id)) return;
    const before = known.slice(0, position);
    order.splice(order.findLastIndex((other) => before.includes(other)) + 1, 0, id);
  });
  return order;
}

/**
 * The file changes of the task card (UL-286), simpler than the checklist's: an attach is never
 * optimistic, because the upload row above the list already shows the file coming, and the
 * server's answer carries everything the list row needs; a detach shows at once and a failure
 * reads the task again, like the field edits do.
 */
export function useTaskFiles({ workspaceSlug, projectKey, taskKey }: UseTaskFilesOptions) {
  const queryClient = useQueryClient();
  // The order of the card's files, those that are being detached included: a row put back finds its
  // place by it.
  const orderRef = useRef<string[]>([]);

  const updateFiles = (task: TaskAddress, next: (files: TaskFile[]) => TaskFile[]) => {
    queryClient.setQueryData<TaskResponse>(
      taskKeys.detail(...task),
      (current) => current && { ...current, files: next(filesOf(current)) },
    );
  };

  // A detail GET already in flight must not land after these writes: its snapshot predates them
  // and would bring the detached row back or drop the just attached one. Cancelling it before
  // touching the cache leaves the invalidation on settling to refill the truth.
  //
  // The task comes with each change: one still on its way takes the functions of the last render,
  // which may be of another task.
  const attachMutation = useMutation({
    mutationFn: ({ task, fileId, session }: FileChange) => {
      // A retry after a sign-out would be sent as whoever signed in meanwhile.
      assertSessionStamp(session);
      return taskFilesAttach(...task, { fileId });
    },
    // Not the client's `always`: nobody presses anything here. The upload attaches itself and its row
    // goes away after a failure too, so a file uploaded just before the network was lost would belong
    // to nothing. It waits for the network instead.
    networkMode: 'online',
    // An attach is idempotent on the server (a repeat answers the stored row), so a dropped
    // connection or a 5xx is worth retrying — the answer may have been lost after the commit;
    // a 4xx is a verdict and never changes on a retry.
    retry: (failureCount, error) => failureCount < 2 && !(isApiError(error) && error.status < 500),
    onSuccess: async (file, { task }) => {
      await queryClient.cancelQueries({ queryKey: taskKeys.detail(...task) });
      // A repeated attach answers the same row: it must not land in the list twice.
      updateFiles(task, (files) =>
        files.some((item) => item.id === file.id) ? files : [...files, file],
      );
    },
    onSettled: (_file, _error, { task }) => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.detail(...task) });
    },
  });

  const detachMutation = useMutation({
    mutationKey: DETACH_KEY,
    mutationFn: ({ task, fileId, session }: FileChange) => {
      // The session may have ended while `onMutate` waited.
      assertSessionStamp(session);
      return taskFilesDetach(...task, fileId);
    },
    onMutate: async ({ task, fileId, session }) => {
      const detailKey = taskKeys.detail(...task);
      await queryClient.cancelQueries({ queryKey: detailKey });
      if (session !== getSessionStamp()) return undefined;
      const files = queryClient.getQueryData<TaskResponse>(detailKey)?.files ?? [];
      orderRef.current = orderWithHidden(orderRef.current, files);
      updateFiles(task, (current) => current.filter((item) => item.id !== fileId));
      return files.find((item) => item.id === fileId);
    },
    // No answer from the server: the row is back at once, for the read below waits for the network.
    onError: (error, { task, session }, detached) => {
      if (!detached || session !== getSessionStamp() || isApiError(error)) return;
      updateFiles(task, (files) => {
        // A read may have brought it back already.
        if (files.some((item) => item.id === detached.id)) return files;
        const order = orderWithHidden(orderRef.current, files);
        const before = order.slice(0, order.indexOf(detached.id));
        const index = files.findLastIndex((item) => before.includes(item.id)) + 1;
        return files.toSpliced(index, 0, detached);
      });
    },
    // Success or failure, the card rereads the server: the row stays gone when the commit
    // happened and comes back when the detach never did.
    onSettled: (_data, _error, { task }) => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.detail(...task) });
    },
  });

  const change = (fileId: string): FileChange => ({
    task: [workspaceSlug, projectKey, taskKey],
    card: taskKeys.detail(workspaceSlug, projectKey, taskKey)[0],
    fileId,
    session: getSessionStamp(),
  });

  return {
    attach: (fileId: string) => attachMutation.mutateAsync(change(fileId)),
    detach: (fileId: string) => {
      const next = change(fileId);
      // A read may bring a row back while its detach is on its way. A second detach is not sent: the
      // first one, failing after it, would put back a file that is gone.
      const isUnderWay = queryClient.isMutating({
        mutationKey: DETACH_KEY,
        predicate: ({ state }) => hashKey([state.variables]) === hashKey([next]),
      });
      if (!isUnderWay) detachMutation.mutate(next);
    },
    attachError: attachMutation.error,
    detachError: detachMutation.error,
  };
}
