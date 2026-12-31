import { useEffect, useRef, useState } from 'react';
import {
  onlineManager,
  type QueryClient,
  useMutation,
  useMutationState,
  useQueryClient,
} from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { BoardResponse, BoardTask } from '@app/contracts';
import { applyTaskMoved, refreshMyTasks, refreshTaskQuery, taskKeys } from '@/entities/task';
import { getSessionStamp, hasApiStatus } from '@/shared/api';
import { toast } from '@/shared/ui/toast';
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
  sendDrop,
  unansweredMoves,
  withAnswers,
} from './move-queue';
import {
  CARD_CHANGED,
  CHANGED_MEANWHILE,
  failureReason,
  type MoveFailure,
  type MoveFailureReason,
  NO_ANSWER,
  NO_OUTCOMES,
  refusesBoard,
  standsIn,
  withBoardRead,
  withFailures,
  withLanded,
  withNewMove,
  withoutFailures,
} from './move-outcomes';

/** Of a 409, or of what would end in one: the user may have changed the card without knowing it. */
function conflictReason(
  queryClient: QueryClient,
  drop: Pick<Drop, 'slug' | 'key' | 'taskId' | 'version'>,
): MoveFailureReason {
  const isMaybeOwn = unansweredMoves(queryClient, drop).some(
    ({ version }) => version === drop.version,
  );
  return isMaybeOwn ? CARD_CHANGED : CHANGED_MEANWHILE;
}

/**
 * The moves of a board and the board they make of the one read: what the server has told in its
 * answers, and over it the moves still on their way. `useMoveTask` draws it; a page that says
 * something about the cards on screen reads the same one.
 */
export function useShownBoard(workspaceSlug: string, projectKey: string, readBoard: BoardResponse) {
  const moves = useMutationState({
    filters: boardMoves({ slug: workspaceSlug, key: projectKey }),
    select: ({ state }) => ({
      status: state.status,
      drop: state.variables as Drop,
      answer: (state.data ?? null) as MoveAnswer,
    }),
  });
  const answers = moves.map(({ answer }) => answer);
  /** What the server has told, on the screen now. */
  const told = withAnswers(readBoard, answers);
  const pending = moves.filter(({ status }) => status === 'pending').map(({ drop }) => drop);
  return { told, shown: withPendingMoves(told, pending), answers, pending };
}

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
  const t = useTranslations('task.board.move');
  const queryClient = useQueryClient();
  const address: BoardAddress = { slug: workspaceSlug, key: projectKey };
  const [outcomes, setOutcomes] = useState(NO_OUTCOMES);
  /** The board whose messages are on the screen; the callbacks below also run after it has gone. */
  const shownRef = useRef<BoardAddress | null>(null);
  useEffect(() => {
    shownRef.current = { slug: workspaceSlug, key: projectKey };
    return () => {
      shownRef.current = null;
    };
  }, [workspaceSlug, projectKey]);

  const {
    told: board,
    shown,
    answers,
    pending,
  } = useShownBoard(workspaceSlug, projectKey, readBoard);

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
      const reason = hasApiStatus(error, 409)
        ? conflictReason(queryClient, drop)
        : failureReason(error);
      setOutcomes((known) => withFailures(known, [drop, ...lost], reason));
      // Of a board the user may not change any more nothing is told elsewhere.
      if (refusesBoard(error)) return;
      if (shownRef.current && isSameBoard(shownRef.current, drop)) return;
      const keys = [...new Set([drop, ...lost].map(({ taskKey }) => taskKey))];
      const key = keys.join(', ');
      // Without an answer nobody knows whether it was moved.
      const told =
        reason === NO_ANSWER
          ? { title: t('failed', { key }), description: t('noAnswer') }
          : { title: t('notMoved', { key, count: keys.length }) };
      toast({ palette: 'danger', ...told });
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

  /** Whether this user has put the card where it stands now, after they saw that version of it. */
  const isOwnPlace = (taskId: string, version: number) => {
    const told = findBoardTask(board, taskId);
    return (
      pendingDrops(queryClient, address).some((waiting) => waiting.taskId === taskId) ||
      answers.some(
        (answer) =>
          answer?.id === taskId &&
          answer.version > version &&
          answer.column.id === told?.columnId &&
          answer.position === told.task.position,
      ) ||
      unansweredMoves(queryClient, { ...address, taskId }).some(
        (lost) => lost.version + 1 === told?.task.version && standsIn(board, lost),
      )
    );
  };

  /** Sends the card to the place, unless somebody else has changed it since the user saw it. */
  const send = (
    { taskId, taskKey, version }: Pick<Drop, 'taskId' | 'taskKey' | 'version'>,
    place: DropPlace,
    isTaken: (now: { task: BoardTask; columnId: string }) => boolean,
  ) => {
    // Judged on what is on the screen, the waiting moves included: back to where the card stood
    // before one of them is a move too.
    const shown = withPendingMoves(board, pendingDrops(queryClient, address));
    const target = moveTarget(shown, taskId, place);
    // Where it stands already, maybe because somebody else has put it where the user wants it.
    if ('skip' in target && target.skip === 'same') return;
    const told = findBoardTask(board, taskId);
    const drop = {
      ...address,
      taskId,
      taskKey,
      place,
      version: told?.task.version ?? version,
      from: { columnId: told?.columnId ?? '', position: told?.task.position ?? '' },
    };
    const refuse = (reason: MoveFailureReason) => {
      setOutcomes((known) => withFailures(withNewMove(known, drop), [drop], reason));
    };
    // The user chose a place for a card they saw elsewhere, or next to one that has left: do not
    // override the other change.
    if (!told || 'skip' in target || isTaken(told)) {
      refuse(conflictReason(queryClient, { ...drop, version }));
      void readAgain(address);
      return;
    }
    // Now, not at its turn: by then the connection may be back, and the move would go out later.
    if (!onlineManager.isOnline()) {
      refuse(NO_ANSWER);
      return;
    }
    setOutcomes((known) => withNewMove(known, drop));
    mutate({ ...drop, stamp: getSessionStamp() });
  };

  const move = (drag: Omit<TaskDragData, 'boardId'>, place: DropPlace) => {
    const { taskId, version, position, leftColumn } = drag;
    send(drag, place, ({ task, columnId }) => {
      // It also leaves its column when an earlier move of this tab fails, and has a new position
      // when one is answered.
      const isTakenAway = leftColumn && !(task.version === version && task.position === position);
      // A new order inside the old column matters only to a drop into that column: a move to
      // another one takes nothing back.
      const isReordered =
        columnId === place.columnId && task.position !== position && !isOwnPlace(taskId, version);
      return isTakenAway || isReordered;
    });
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
    for (const failure of again) {
      const { taskId, place, version, from } = failure;
      const shown = withPendingMoves(board, pendingDrops(queryClient, address));
      // The place was chosen for a card that stood elsewhere: the user has to choose again. A new
      // title takes nothing back.
      send(
        failure,
        placeStillThere(shown, { taskId, place }),
        ({ task, columnId }) =>
          !(columnId === from.columnId && task.position === from.position) &&
          !isOwnPlace(taskId, version),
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
    board: shown,
    move,
    pendingTaskKeys: pending.map(({ taskKey }) => taskKey),
    landed: outcomes.landed.find((landed) => isSameBoard(landed, address)),
    failures,
    /** `undefined` when no failed card and its column are on the board any more. */
    retry: failures.some(canRetry) ? retry : undefined,
    dismiss,
  };
}
