import type { BoardResponse } from '@app/contracts';
import { type DropPlace, findBoardTask, slotOf } from './move-target';

/** A card and the place the user has dropped it on. */
export interface PlacedTask {
  taskId: string;
  place: DropPlace;
}

/**
 * The board to draw while moves wait for the server (UL-298): every card stands where it was
 * dropped, in the order of the drops. Next to a card that has left the column means the end of it,
 * and a move to a column that is gone is not shown. The board given is what the server and its
 * events have said, and is not changed: a move that fails is only left out the next time, so
 * nothing that others did meanwhile can be overwritten. Untouched columns stay the same objects.
 */
export function withPendingMoves(
  board: BoardResponse,
  moves: readonly PlacedTask[],
): BoardResponse {
  let shown = board;
  for (const { taskId, place } of moves) {
    const moved = findBoardTask(shown, taskId);
    const target = shown.columns.find(({ id }) => id === place.columnId);
    if (!moved || !target) continue;
    const others = target.tasks.filter(({ id }) => id !== taskId);
    const slot = slotOf(others, place) ?? others.length;
    if (target.tasks[slot]?.id === taskId) continue;
    shown = {
      ...shown,
      columns: shown.columns.map((column) => {
        if (column === target) return { ...column, tasks: others.toSpliced(slot, 0, moved.task) };
        if (column.id !== moved.columnId) return column;
        return { ...column, tasks: column.tasks.filter(({ id }) => id !== taskId) };
      }),
    };
  }
  return shown;
}

/**
 * The waiting moves that make no sense once `failed` has not happened: later ones of the same card,
 * and those that put another card next to it, where it no longer stands. And what leans on these.
 */
export function movesLeaningOn<T extends PlacedTask>(failed: T, waiting: readonly T[]): T[] {
  const backInPlace = new Set([failed.taskId]);
  return waiting.filter(({ taskId, place }) => {
    const leans = backInPlace.has(taskId) || backInPlace.has(place.nextTo?.taskId ?? '');
    if (leans) backInPlace.add(taskId);
    return leans;
  });
}

/** The place to ask for again: the end of the column when the card it was next to has left it. */
export function placeStillThere(board: BoardResponse, { taskId, place }: PlacedTask): DropPlace {
  const column = board.columns.find(({ id }) => id === place.columnId);
  const others = column?.tasks.filter(({ id }) => id !== taskId) ?? [];
  return slotOf(others, place) === undefined ? { columnId: place.columnId } : place;
}
