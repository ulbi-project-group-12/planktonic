import { useState } from 'react';
import { onlineManager, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { BoardResponse } from '@app/contracts';
import { refreshMyTasks, refreshTaskQuery, taskKeys } from '@/entities/task';
import {
  type ApiErrorSource,
  getSessionStamp,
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
 * Waits for `done`, but not longer than the browser stays online: a board read that the connection
 * was lost under is held until it returns, and nothing should stay blocked for that long.
 */
async function whileOnline(done: Promise<unknown>): Promise<void> {
  if (!onlineManager.isOnline()) return;
  let stop: () => void = () => undefined;
  const offline = new Promise<void>((resolve) => {
    stop = onlineManager.subscribe((online) => {
      if (!online) resolve();
    });
  });
  try {
    await Promise.race([done, offline]);
  } finally {
    stop();
  }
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
  const [failure, setFailure] = useState<(MoveTaskError & { board: string }) | null>(null);
  const boardPath = `${workspaceSlug}/${projectKey}`;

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
      onMutate: () => ({ stamp: getSessionStamp() }),
      // Shown from here, not from the state of the mutation: that one stays pending until the
      // board has been read again.
      onError: (error: unknown, { slug, key, taskKey }, context) => {
        if (context?.stamp !== getSessionStamp()) return;
        const source = isApiError(error) ? error : null;
        setFailure({ board: `${slug}/${key}`, taskKey, source });
      },
      onSettled: async (_task, _error, { slug, key, taskKey }, context) => {
        // The session that sent the move is over: its answer touches nothing of the next one.
        if (context?.stamp !== getSessionStamp()) return;
        for (const queryKey of [
          taskKeys.detail(slug, key, taskKey),
          taskKeys.events(slug, key, taskKey),
          taskKeys.list(slug, key),
        ]) {
          void queryClient.invalidateQueries({ queryKey });
        }
        void refreshMyTasks(queryClient, slug);
        await whileOnline(refreshTaskQuery(queryClient, taskKeys.board(slug, key)));
      },
    },
  });

  const move = (board: BoardResponse, drag: TaskDragData, toColumnId: string) => {
    const moved = findBoardTask(board, drag.taskId);
    const data = moveTarget(board, drag.taskId, toColumnId);
    // Its own column, or somebody else has already put it where the user wants it.
    if (moved && !data) return;
    // The user chose a column for a card they saw elsewhere: do not override the other change.
    if (!data || drag.leftColumn) {
      mutation.reset();
      const source = { code: 'task.version_conflict' };
      setFailure({ board: boardPath, taskKey: drag.taskKey, source });
      void refreshBoard();
      return;
    }
    setFailure(null);
    mutation.mutate({ slug: workspaceSlug, key: projectKey, taskKey: drag.taskKey, data });
  };

  const error: MoveTaskError | null = failure?.board === boardPath ? failure : null;
  const dismiss = () => {
    setFailure(null);
  };

  const movedTaskKey =
    mutation.isSuccess && ofThisBoard(mutation.variables) ? mutation.variables.taskKey : undefined;

  return { move, isBusy, pendingTaskKey, movedTaskKey, error, dismiss };
}
