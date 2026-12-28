import { useEffect, useState } from 'react';
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { BoardResponse } from '@app/contracts';
import { applyTaskMoved, refreshMyTasks, refreshTaskQuery, taskKeys } from '@/entities/task';
import { getSessionStamp } from '@/shared/api';
import { type DropPlace, findBoardTask, moveTarget } from '../lib/move-target';
import { movesLeaningOn, placeStillThere, withPendingMoves } from '../lib/pending-moves';
import type { TaskDragData } from './drag-data';
import {
  type BoardAddress,
  boardMoves,
  type Drop,
  isQueued,
  isSameBoard,
  loadedBoard,
  type MoveAnswer,
  moveAnswered,
  moveKey,
  MoveNotSentError,
  pendingDrops,
  removeDrops,
  removeWaitingElsewhere,
  sendDrop,
  withAnswers,
} from './move-queue';
import {
  CHANGED_MEANWHILE,
  failureReason,
  type MoveFailure,
  NO_OUTCOMES,
  refusesBoard,
  withBoardRead,
  withFailures,
  withLanded,
  withNewMove,
  withoutFailures,
} from './move-outcomes';

/**
 * Moving cards on the board (UL-296, UL-297) without waiting for the server (UL-298).
 *
 * The moves on their way are a layer over the board, `board` below, and are never written into its
 * cache: that stays what the server and its events have said. A failed move leaves the layer, and
 * the card stands where the server has it now. The layer is made of the pending mutations, so a
 * board opened again during a move shows it too.
 *
 * Moves of one board are sent one after another (`scope`). Nothing slow may be awaited in the
 * callbacks: the next move starts, and the card stops being busy, only when they return.
 */
export function useMoveTask(workspaceSlug: string, projectKey: string, readBoard: BoardResponse) {
  const queryClient = useQueryClient();
  const address: BoardAddress = { slug: workspaceSlug, key: projectKey };
  const [outcomes, setOutcomes] = useState(NO_OUTCOMES);

  const moves = useMutationState({
    filters: boardMoves(address),
    select: ({ state }) => ({
      status: state.status,
      drop: state.variables as Drop,
      answer: (state.data ?? null) as MoveAnswer,
    }),
  });
  const answers = moves.map(({ answer }) => answer);
  /** What the server has told, on the screen now. */
  const board = withAnswers(readBoard, answers);
  const pending = moves.filter(({ status }) => status === 'pending').map(({ drop }) => drop);

  useEffect(() => {
    removeWaitingElsewhere(queryClient, { slug: workspaceSlug, key: projectKey });
  }, [queryClient, workspaceSlug, projectKey]);

  /** Reads the board again; the failures it shows to be none are taken back. */
  const readAgain = async ({ slug, key }: BoardAddress) => {
    const stamp = getSessionStamp();
    const boardKey = taskKeys.board(slug, key);
    await refreshTaskQuery(queryClient, boardKey);
    const read = queryClient.getQueryState<BoardResponse>(boardKey);
    if (stamp !== getSessionStamp() || read?.status !== 'success' || read.isInvalidated) return;
    const fresh = read.data;
    if (fresh) setOutcomes((known) => withBoardRead(known, { slug, key }, fresh));
  };

  const { mutate } = useMutation<MoveAnswer, unknown, Drop>({
    mutationKey: moveKey(address),
    mutationFn: (drop) => sendDrop(queryClient, drop),
    scope: { id: `task-move:${workspaceSlug}/${projectKey}` },
    // Offline the request fails at once; the default would hold it and send the move later, over
    // whatever happened to the board meanwhile.
    networkMode: 'always',
    onSuccess: (answer, drop) => {
      if (!isQueued(queryClient, drop)) return;
      const { slug, key, taskId, taskKey } = drop;
      if (answer) {
        moveAnswered(queryClient, drop, answer);
        // As the event about it would: the move is still in the layer, so the card never goes back.
        const { column, position, version } = answer;
        const event = { workspaceSlug: slug, projectKey: key, taskId, taskKey, position, version };
        applyTaskMoved(queryClient, { ...event, columnId: column.id });
      }
      const told = loadedBoard(queryClient, drop);
      setOutcomes((known) => withLanded(known, drop, told && withAnswers(told, [answer])));
    },
    onError: (error, drop) => {
      if (!isQueued(queryClient, drop)) return;
      const waiting = pendingDrops(queryClient, drop).filter((other) => other !== drop);
      const lost = refusesBoard(error) ? waiting : movesLeaningOn(drop, waiting);
      removeDrops(queryClient, drop, lost);
      setOutcomes((known) => withFailures(known, [drop, ...lost], failureReason(error)));
    },
    onSettled: (answer, error, drop) => {
      const { slug, key, taskKey, stamp } = drop;
      if (stamp !== getSessionStamp()) return;
      // Nothing was sent.
      if (answer === null || error instanceof MoveNotSentError) return;
      for (const queryKey of [
        taskKeys.detail(slug, key, taskKey),
        taskKeys.events(slug, key, taskKey),
        taskKeys.list(slug, key),
      ]) {
        void queryClient.invalidateQueries({ queryKey });
      }
      void refreshMyTasks(queryClient, slug);
      void readAgain(drop);
    },
  });

  const move = (drag: Omit<TaskDragData, 'boardId'>, place: DropPlace) => {
    const { taskId, taskKey } = drag;
    const waiting = pendingDrops(queryClient, address);
    // Judged on what is on the screen, the waiting moves included: back to where the card stood
    // before one of them is a move too.
    const target = moveTarget(withPendingMoves(board, waiting), taskId, place);
    // Where it stands already, maybe because somebody else has put it where the user wants it.
    if ('skip' in target && target.skip === 'same') return;
    const told = findBoardTask(board, taskId);
    // Whether somebody else has changed the card since it was picked up. It also leaves its column
    // when an earlier move of this tab fails, and has a new position when one is answered.
    const isTakenAway =
      drag.leftColumn &&
      !(told?.task.version === drag.version && told.task.position === drag.position);
    const isOwnMove =
      waiting.some((other) => other.taskId === taskId) ||
      answers.some((answer) => answer?.id === taskId && answer.position === told?.task.position);
    // A new order inside the old column matters only to a drop into that column: a move to another
    // one takes nothing back.
    const isReordered =
      told?.columnId === place.columnId && told.task.position !== drag.position && !isOwnMove;
    // The user chose a place for a card they saw elsewhere, or next to one that has left: do not
    // override the other change.
    if (!told || 'skip' in target || isTakenAway || isReordered) {
      const failed = { ...address, taskId, taskKey, place };
      setOutcomes((known) => withFailures(known, [failed], CHANGED_MEANWHILE));
      void readAgain(address);
      return;
    }
    const { version } = told.task;
    const drop = { ...address, taskId, taskKey, place, version, stamp: getSessionStamp() };
    setOutcomes((known) => withNewMove(known, drop));
    mutate(drop);
  };

  const failures = outcomes.failures.filter((failure) => isSameBoard(failure, address));
  const canRetry = ({ retryable, taskId, place }: MoveFailure) =>
    retryable &&
    findBoardTask(board, taskId) !== undefined &&
    board.columns.some(({ id }) => id === place.columnId);

  /** Sends the failed moves again, in their order, from the board on the screen. */
  const retry = () => {
    const again = failures.filter(({ retryable }) => retryable);
    setOutcomes((known) =>
      // One that stands there by now is not sent again.
      withoutFailures(withBoardRead(known, address, board), (failure) => again.includes(failure)),
    );
    for (const { taskId, taskKey, place } of again) {
      const shown = withPendingMoves(board, pendingDrops(queryClient, address));
      const { position = '', version = 0 } = findBoardTask(board, taskId)?.task ?? {};
      move(
        { taskId, taskKey, position, version, leftColumn: false },
        placeStillThere(shown, { taskId, place }),
      );
    }
  };

  const dismiss = (retryable: boolean) => {
    setOutcomes((known) =>
      withoutFailures(
        known,
        (failure) => failure.retryable === retryable && isSameBoard(failure, address),
      ),
    );
  };

  return {
    /** The board to draw: with every card where the user has put it. */
    board: withPendingMoves(board, pending),
    move,
    pendingTaskKeys: pending.map(({ taskKey }) => taskKey),
    landed: outcomes.landed.find((landed) => isSameBoard(landed, address)),
    failures,
    /** `undefined` when no failed card and its column are on the board any more. */
    retry: failures.some(canRetry) ? retry : undefined,
    dismiss,
  };
}
