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

/** Above the first card of the whole column, the moved one aside; the end of an empty column. */
export function placeAtTop(board: BoardResponse, columnId: string, taskId: string): DropPlace {
  const column = board.columns.find(({ id }) => id === columnId);
  const first = column?.tasks.find(({ id }) => id !== taskId);
  return first ? { columnId, nextTo: { taskId: first.id, edge: 'top' } } : { columnId };
}

/** The cards around a slot of a column the moved card has been taken out of. */
function neighbors(others: BoardTask[], slot: number) {
  return { beforeId: others[slot - 1]?.id ?? null, afterId: others[slot]?.id ?? null };
}

/** Where a place is among the other cards; `undefined` when the card it is next to is not there. */
export function slotOf(others: BoardTask[], { nextTo }: DropPlace): number | undefined {
  if (!nextTo) return others.length;
  const index = others.findIndex(({ id }) => id === nextTo.taskId);
  if (index === -1) return undefined;
  return nextTo.edge === 'top' ? index : index + 1;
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
  // Dropped on itself.
  if (place.nextTo?.taskId === taskId) return { skip: own ? 'same' : 'gone' };
  const slot = slotOf(others, place);
  if (slot === undefined) return { skip: 'gone' };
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
