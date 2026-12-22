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

/**
 * The move that puts a card at the end of another column: after the last card there, with nothing
 * below. `null` when there is nothing to send: the card or the column is gone, or the card is in
 * that column already (the order inside a column is UL-297).
 */
export function moveTarget(
  board: BoardResponse,
  taskId: string,
  toColumnId: string,
): MoveTaskRequest | null {
  const moved = findBoardTask(board, taskId);
  const column = board.columns.find(({ id }) => id === toColumnId);
  if (!moved || !column || moved.columnId === column.id) return null;
  const last = column.tasks.filter(({ id }) => id !== taskId).at(-1);
  return { toColumnId, beforeId: last?.id ?? null, afterId: null, version: moved.task.version };
}
