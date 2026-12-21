import { useState } from 'react';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import type { BoardResponse } from '@app/contracts';
import { refreshMyTasks, refreshTaskQuery, taskKeys } from '@/entities/task';
import {
  type ApiErrorSource,
  getTaskMoveMutationKey,
  isApiError,
  type TaskMoveMutationVariables,
  useTaskMove,
} from '@/shared/api';
import { findBoardTask, moveTarget } from '../lib/move-target';
import type { TaskDragData } from './drag-data';

export interface MoveTaskError {
  taskKey: string;
  /** What `useApiErrorText` reads; `null` when the server gave no answer. */
  source: ApiErrorSource | object | null;
}

/**
 * Moving a card to the end of another column (UL-296). The card waits for the server: the board is
 * read again after any answer, and until then the move counts as in flight.
 *
 * One move per board at a time: no card is picked up while `isBusy()`. A second move would be
 * computed on a board that does not show the first yet, and could name a neighbour that is no
 * longer the last card of its column.
 */
export function useMoveTask(workspaceSlug: string, projectKey: string) {
  const queryClient = useQueryClient();
  /** The card somebody else moved or removed while it was being dragged here. */
  const [changedMeanwhile, setChangedMeanwhile] = useState<string | null>(null);

  const ofThisBoard = (variables: unknown) => {
    const { slug, key } = variables as TaskMoveMutationVariables;
    return slug === workspaceSlug && key === projectKey;
  };
  const moves = {
    mutationKey: getTaskMoveMutationKey(),
    predicate: (move: { state: { variables?: unknown } }) => ofThisBoard(move.state.variables),
  };
  // From the mutation cache, so a board opened again during a move knows about it too.
  const pendingTaskKey = useMutationState({
    filters: { ...moves, status: 'pending' },
    select: (move) => (move.state.variables as TaskMoveMutationVariables).taskKey,
  }).at(-1);
  /** Read at the moment of the call: a render may be older than the move it has to see. */
  const isBusy = () => queryClient.isMutating(moves) > 0;

  const refreshBoard = () =>
    refreshTaskQuery(queryClient, taskKeys.board(workspaceSlug, projectKey));

  const mutation = useTaskMove({
    mutation: {
      // Offline the request fails at once; the default would hold it and send the move later, over
      // whatever happened to the board meanwhile.
      networkMode: 'always',
      onSettled: async (_task, _error, { slug, key, taskKey }) => {
        for (const queryKey of [
          taskKeys.detail(slug, key, taskKey),
          taskKeys.events(slug, key, taskKey),
          taskKeys.list(slug, key),
        ]) {
          void queryClient.invalidateQueries({ queryKey });
        }
        void refreshMyTasks(queryClient, slug);
        await refreshTaskQuery(queryClient, taskKeys.board(slug, key));
      },
    },
  });

  const move = (board: BoardResponse, drag: TaskDragData, toColumnId: string) => {
    const moved = findBoardTask(board, drag.taskId);
    const data = moveTarget(board, drag.taskId, toColumnId);
    // Its own column, or somebody else has already put it where the user wants it.
    if (moved && !data) return;
    // The user chose a column for a card they saw elsewhere: do not override the other change.
    if (!data || moved?.columnId !== drag.fromColumnId) {
      mutation.reset();
      setChangedMeanwhile(drag.taskKey);
      void refreshBoard();
      return;
    }
    setChangedMeanwhile(null);
    mutation.mutate({ slug: workspaceSlug, key: projectKey, taskKey: drag.taskKey, data });
  };

  let error: MoveTaskError | null = null;
  if (changedMeanwhile !== null) {
    error = { taskKey: changedMeanwhile, source: { code: 'task.version_conflict' } };
  } else if (mutation.isError && ofThisBoard(mutation.variables)) {
    const failure: unknown = mutation.error;
    error = {
      taskKey: mutation.variables.taskKey,
      source: isApiError(failure) ? failure : null,
    };
  }

  const dismiss = () => {
    setChangedMeanwhile(null);
    mutation.reset();
  };

  const movedTaskKey =
    mutation.isSuccess && ofThisBoard(mutation.variables) ? mutation.variables.taskKey : undefined;

  return { move, isBusy, pendingTaskKey, movedTaskKey, error, dismiss };
}
