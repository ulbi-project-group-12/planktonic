import type { BoardResponse, BoardTask, MoveTaskRequest } from '@app/contracts';

/** A card of the board with the column it is in. */
export function findBoardTask(
  board: BoardResponse,
  taskId: string,
): { task: BoardTask; columnId: string } | undefined {
  for (const column of board.columns) {
    const task = column.tasks.find(({ id }) => id === taskId);
    if (task) return { task, columnId: column.id };
  }
  return undefined;
}

export interface DropPlace {
  columnId: string;
  /** The card the drop is next to; without it the place is the end of the column. */
  nextTo?: { taskId: string; edge: 'top' | 'bottom' };
}

/**
 * `same`: the card stands there already. `gone`: the card, the column or the neighbour is not
 * where the user saw it.
 */
export type MoveTarget = { data: MoveTaskRequest } | { skip: 'same' | 'gone' };

/** The cards around a slot of a column the moved card has been taken out of. */
function neighbors(others: BoardTask[], slot: number) {
  return { beforeId: others[slot - 1]?.id ?? null, afterId: others[slot]?.id ?? null };
}

/**
 * The move that puts a card in a place of the board as it is now: between the card that ends up
 * above (`beforeId`) and the one below (`afterId`), the moved card left out.
 */
export function moveTarget(board: BoardResponse, taskId: string, place: DropPlace): MoveTarget {
  const moved = findBoardTask(board, taskId);
  const column = board.columns.find(({ id }) => id === place.columnId);
  if (!moved || !column) return { skip: 'gone' };
  const own = moved.columnId === column.id;
  const others = column.tasks.filter(({ id }) => id !== taskId);
  let slot = others.length;
  if (place.nextTo) {
    const { taskId: nextTo, edge } = place.nextTo;
    // Dropped on itself.
    if (nextTo === taskId) return { skip: own ? 'same' : 'gone' };
    const index = others.findIndex(({ id }) => id === nextTo);
    if (index === -1) return { skip: 'gone' };
    slot = edge === 'top' ? index : index + 1;
  }
  const pair = neighbors(others, slot);
  if (own) {
    const index = column.tasks.findIndex(({ id }) => id === taskId);
    const current = neighbors(others, index);
    if (current.beforeId === pair.beforeId && current.afterId === pair.afterId) {
      return { skip: 'same' };
    }
  }
  return { data: { toColumnId: column.id, ...pair, version: moved.task.version } };
}
