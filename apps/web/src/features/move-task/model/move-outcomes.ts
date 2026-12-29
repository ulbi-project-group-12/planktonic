import type { BoardColumnWithTasks, BoardResponse } from '@app/contracts';
import { type ApiErrorSource, getApiErrorCode, hasApiStatus, isApiError } from '@/shared/api';
import { moveTarget } from '../lib/move-target';
import type { PlacedTask } from '../lib/pending-moves';
import { type BoardAddress, type Drop, isSameBoard } from './move-queue';

/** Where a moved card stands on the board. */
export interface TaskPlace {
  column: BoardColumnWithTasks;
  place: number;
  count: number;
}

/** `undefined` when the board does not show the card in the column it was sent to. */
function placeOf(
  board: BoardResponse,
  { taskId, place }: Pick<Drop, 'taskId' | 'place'>,
): TaskPlace | undefined {
  const column = board.columns.find(({ id }) => id === place.columnId);
  const index = column?.tasks.findIndex(({ id }) => id === taskId) ?? -1;
  if (!column || index === -1) return undefined;
  return { column, place: index + 1, count: column.tasks.length };
}

/** Whether the board has the card in the place the user has chosen for it. */
export function standsIn(board: BoardResponse, { taskId, place }: PlacedTask): boolean {
  const target = moveTarget(board, taskId, place);
  return 'skip' in target && target.skip === 'same';
}

/** Why a card went back. */
export interface MoveFailureReason {
  /** Asking for the same place again can help. */
  retryable: boolean;
  /**
   * The board is not what the user saw: `card` when it may be their own move that has changed it,
   * one whose answer was lost.
   */
  changed: 'others' | 'card' | false;
  /** What `useApiErrorText` reads; `null` when the server gave no answer. */
  source: ApiErrorSource | object | null;
}

export type MoveFailure = MoveFailureReason &
  Pick<Drop, 'slug' | 'key' | 'taskId' | 'taskKey' | 'place' | 'version' | 'from'>;

export const CHANGED_MEANWHILE: MoveFailureReason = {
  retryable: false,
  changed: 'others',
  source: null,
};

/** The user did not hear of the end of an earlier move of the card: nobody is blamed. */
export const CARD_CHANGED: MoveFailureReason = { ...CHANGED_MEANWHILE, changed: 'card' };

/** The same as a request without an answer. */
export const NO_ANSWER: MoveFailureReason = { retryable: true, changed: false, source: null };

const NEIGHBOR_CODES = ['task.move_neighbor_invalid', 'task.move_neighbors_not_adjacent'];

export function failureReason(error: unknown): MoveFailureReason {
  if (hasApiStatus(error, 409)) return CHANGED_MEANWHILE;
  if (!isApiError(error)) return NO_ANSWER;
  // The card is as the user saw it, only the cards around the place are not.
  if (NEIGHBOR_CODES.includes(getApiErrorCode(error)?.code ?? '')) {
    return { ...CHANGED_MEANWHILE, retryable: true };
  }
  const retryable = error.status >= 500 || error.status === 408 || error.status === 429;
  return { retryable, changed: false, source: error };
}

/** Whether the answer refuses every move on the board, not only this one. */
export function refusesBoard(error: unknown): boolean {
  if (hasApiStatus(error, 403)) return true;
  return hasApiStatus(error, 404) && getApiErrorCode(error)?.code !== 'task.not_found';
}

/** What the user is told about their moves, on every board shown here since. */
export interface MoveOutcomes {
  /** One per card, in the order in which «Retry» sends them. */
  failures: readonly MoveFailure[];
  /** The last move that has come true on each board. Taken once: later moves of others are not it. */
  landed: readonly (BoardAddress & { taskKey: string; place: TaskPlace | undefined })[];
}

export const NO_OUTCOMES: MoveOutcomes = { failures: [], landed: [] };

const isSameCard = (a: BoardAddress & { taskId: string }, b: typeof a) =>
  a.taskId === b.taskId && isSameBoard(a, b);

/** Of several moves of a card the last place counts, at the turn of the first. */
export function withFailures(
  outcomes: MoveOutcomes,
  drops: readonly Omit<Drop, 'stamp'>[],
  reason: MoveFailureReason,
): MoveOutcomes {
  const failures = [...outcomes.failures];
  for (const { slug, key, taskId, taskKey, place, version, from } of drops) {
    const failure = { slug, key, taskId, taskKey, place, version, from, ...reason };
    const index = failures.findIndex((known) => isSameCard(known, failure));
    // A new drop clears what is known of its card (`withNewMove`), so that is of a later drop,
    // refused before this one has ended: the user has asked for its place last.
    const later = outcomes.failures.find((known) => isSameCard(known, failure));
    if (index === -1) failures.push(failure);
    else if (!later) failures[index] = failure;
    else if (later.retryable) failures[index] = { ...later, ...reason };
  }
  return { ...outcomes, failures };
}

export function withoutFailures(
  outcomes: MoveOutcomes,
  isGone: (failure: MoveFailure) => boolean,
): MoveOutcomes {
  return { ...outcomes, failures: outcomes.failures.filter((failure) => !isGone(failure)) };
}

/** A new move of a card: what was said about its last one is over. */
export function withNewMove(outcomes: MoveOutcomes, drop: Omit<Drop, 'stamp'>): MoveOutcomes {
  return {
    failures: outcomes.failures.filter((failure) => !isSameCard(failure, drop)),
    landed: outcomes.landed.filter((landed) => !isSameBoard(landed, drop)),
  };
}

export function withLanded(
  outcomes: MoveOutcomes,
  {
    slug,
    key,
    taskKey,
    taskId,
    place,
  }: Pick<Drop, 'slug' | 'key' | 'taskKey' | 'taskId' | 'place'>,
  board: BoardResponse | undefined,
): MoveOutcomes {
  const others = outcomes.landed.filter((landed) => !isSameBoard(landed, { slug, key }));
  const stands = board && placeOf(board, { taskId, place });
  return { ...outcomes, landed: [...others, { slug, key, taskKey, place: stands }] };
}

/**
 * After the board was read again: a card that stands where the user wanted it has not failed. The
 * answer to its move was lost, or somebody else has put it there.
 */
export function withBoardRead(
  outcomes: MoveOutcomes,
  address: BoardAddress,
  board: BoardResponse,
): MoveOutcomes {
  return outcomes.failures.reduce((next, failure) => {
    if (!isSameBoard(failure, address)) return next;
    if (!standsIn(board, failure)) return next;
    return withLanded(
      withoutFailures(next, (known) => known === failure),
      failure,
      board,
    );
  }, outcomes);
}
