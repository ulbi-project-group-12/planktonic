import { useRef, useState } from 'react';
import { onlineManager, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { BoardColumnWithTasks, BoardResponse } from '@app/contracts';
import { refreshMyTasks, refreshTaskQuery, taskKeys } from '@/entities/task';
import {
  type ApiErrorSource,
  getSessionStamp,
  getTaskMoveMutationKey,
  isApiError,
  type TaskMoveMutationVariables,
  useTaskMove,
} from '@/shared/api';
import { type DropPlace, findBoardTask, moveTarget } from '../lib/move-target';
import type { TaskDragData } from './drag-data';

/** Where the moved card stood on the board read after the move. */
export interface TaskPlace {
  column: BoardColumnWithTasks;
  place: number;
  count: number;
}

/** `undefined` when the board does not show the card in the column it was sent to. */
function placeOf(
  board: BoardResponse | undefined,
  taskKey: string,
  columnId: string,
): TaskPlace | undefined {
  const column = board?.columns.find(({ id }) => id === columnId);
  const index = column?.tasks.findIndex(({ key }) => key === taskKey) ?? -1;
  if (!column || index === -1) return undefined;
  return { column, place: index + 1, count: column.tasks.length };
}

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
 * Moving a card to a place on the board (UL-296, UL-297). The card waits for the server: the board
 * is read again after any answer, and until then the move counts as in flight.
 *
 * One move per board at a time: no card is picked up while `isBusy()`. A second move would be
 * computed on a board that does not show the first yet, and could name neighbours that no longer
 * stand next to each other. The pair is taken at the drop, from the board shown then.
 */
export function useMoveTask(workspaceSlug: string, projectKey: string) {
  const queryClient = useQueryClient();
  const [failure, setFailure] = useState<(MoveTaskError & { board: string }) | null>(null);
  const boardPath = `${workspaceSlug}/${projectKey}`;
  // Taken once: what others do to the card later is not this user's move.
  const [landed, setLanded] = useState<TaskPlace | undefined>(undefined);
  // A move of another board shown here earlier may be answered after this one.
  const lastSentRef = useRef<TaskMoveMutationVariables>(undefined);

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
      onSettled: async (_task, error, variables, context) => {
        const { slug, key, taskKey, data } = variables;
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
        const boardKey = taskKeys.board(slug, key);
        await whileOnline(refreshTaskQuery(queryClient, boardKey));
        if (error || context.stamp !== getSessionStamp() || lastSentRef.current !== variables)
          return;
        // A read that failed or waits for the connection leaves the old board: no place from it.
        const read = queryClient.getQueryState<BoardResponse>(boardKey);
        const stale = !onlineManager.isOnline() || read?.isInvalidated;
        setLanded(stale ? undefined : placeOf(read?.data, taskKey, data.toColumnId));
      },
    },
  });

  const move = (board: BoardResponse, drag: TaskDragData, place: DropPlace) => {
    const target = moveTarget(board, drag.taskId, place);
    // Where it stands already, maybe because somebody else has put it where the user wants it.
    if ('skip' in target && target.skip === 'same') return;
    // The user chose a place for a card they saw elsewhere, or next to one that has left: do not
    // override the other change. A new order inside the old column matters only to a drop into
    // that column: a move to another one takes nothing back.
    const moved = findBoardTask(board, drag.taskId);
    const reordered = moved?.columnId === place.columnId && moved.task.position !== drag.position;
    if ('skip' in target || drag.leftColumn || reordered) {
      mutation.reset();
      const source = { code: 'task.version_conflict' };
      setFailure({ board: boardPath, taskKey: drag.taskKey, source });
      void refreshBoard();
      return;
    }
    setFailure(null);
    setLanded(undefined);
    const { data } = target;
    const variables = { slug: workspaceSlug, key: projectKey, taskKey: drag.taskKey, data };
    lastSentRef.current = variables;
    mutation.mutate(variables);
  };

  const error: MoveTaskError | null = failure?.board === boardPath ? failure : null;
  const dismiss = () => {
    setFailure(null);
  };

  const moved =
    mutation.isSuccess && ofThisBoard(mutation.variables)
      ? { taskKey: mutation.variables.taskKey, landed }
      : undefined;

  return { move, isBusy, pendingTaskKey, moved, error, dismiss };
}
