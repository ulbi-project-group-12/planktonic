import type { BoardResponse, MoveTaskRequest, MoveTaskResponse } from '@app/contracts';

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** A position key strictly between two others, as the api makes them; without one, past the end. */
export function mockPositionBetween(before?: string, after?: string): string {
  let key = '';
  let top = after;
  for (let index = 0; ; index += 1) {
    const low = Math.max(0, DIGITS.indexOf(before?.[index] ?? '0'));
    const high = top === undefined ? DIGITS.length : DIGITS.indexOf(top[index] ?? '0');
    if (high - low > 1) return key + DIGITS.charAt((low + high) >> 1);
    key += DIGITS.charAt(low);
    // Below the upper key from here on, whatever follows.
    if (high > low) top = undefined;
  }
}

/** The board after a move, and the answer to it. `undefined` when the card is not there. */
export function mockMoveTask(
  board: BoardResponse,
  taskKey: string,
  { toColumnId, beforeId, afterId, version }: MoveTaskRequest,
): { board: BoardResponse; answer: MoveTaskResponse } | undefined {
  const cards = board.columns.flatMap(({ tasks }) => tasks);
  const card = cards.find(({ key }) => key === taskKey);
  if (!card) return undefined;
  const positionOf = (taskId: string | null) => cards.find(({ id }) => id === taskId)?.position;
  const position = mockPositionBetween(positionOf(beforeId), positionOf(afterId));
  const moved = { ...card, position, version: version + 1 };
  const columns = board.columns.map((column) => {
    const tasks = column.tasks.filter(({ id }) => id !== card.id);
    if (column.id !== toColumnId) return { ...column, tasks };
    const slot = tasks.findIndex(({ id }) => id === beforeId) + 1;
    return { ...column, tasks: tasks.toSpliced(slot, 0, moved) };
  });
  return {
    board: { columns },
    answer: { ...moved, column: { id: toColumnId } } as MoveTaskResponse,
  };
}
