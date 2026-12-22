import type {
  BoardColumnWithTasks,
  BoardResponse,
  BoardTask,
  TaskMovedEvent,
} from '@app/contracts';

/** What a `task:moved` event says about the card, without the board it names. */
export type BoardEvent = Pick<TaskMovedEvent, 'taskId' | 'columnId' | 'position' | 'version'>;

/** Puts the card where its key belongs. Keys compare byte-wise, and so do ASCII strings here. */
function insertByPosition(tasks: BoardTask[], task: BoardTask): BoardTask[] {
  const next = tasks.findIndex(({ position }) => position > task.position);
  return next === -1 ? [...tasks, task] : tasks.toSpliced(next, 0, task);
}

/**
 * The board after a `task:moved` event (UL-299): the card stands in the column and at the position
 * the event names, everything else is untouched. An event that is not newer than the card changes
 * nothing and returns the same object: a late one, a repeated one, the echo of a move this tab has
 * already read. `undefined` when the board does not hold the task or the column: it has to be read
 * again.
 */
export function applyBoardEvent(
  board: BoardResponse,
  event: BoardEvent,
): BoardResponse | undefined {
  const { taskId, columnId, position, version } = event;
  const task = board.columns.flatMap(({ tasks }) => tasks).find(({ id }) => id === taskId);
  if (!task) return undefined;
  if (version <= task.version) return board;
  if (!board.columns.some(({ id }) => id === columnId)) return undefined;

  const moved = { ...task, position, version };
  const withMovedCard = (column: BoardColumnWithTasks): BoardColumnWithTasks => {
    const others = column.tasks.filter(({ id }) => id !== taskId);
    if (column.id === columnId) return { ...column, tasks: insertByPosition(others, moved) };
    return others.length === column.tasks.length ? column : { ...column, tasks: others };
  };
  return { columns: board.columns.map(withMovedCard) };
}

/**
 * A board just read, with the cards that moved while the read was on its way kept where their
 * events put them: the answer may predate the move, and the card would jump back until the next
 * read. The other fields of the card come from the read.
 */
export function keepNewerMoves(
  shown: BoardResponse | undefined,
  read: BoardResponse,
): BoardResponse {
  if (!shown) return read;
  const readVersions = new Map(
    read.columns.flatMap(({ tasks }) => tasks).map(({ id, version }) => [id, version]),
  );
  let board = read;
  for (const { id: columnId, tasks } of shown.columns) {
    for (const { id: taskId, position, version } of tasks) {
      // A card the read does not have is gone.
      if (version <= (readVersions.get(taskId) ?? Infinity)) continue;
      board = applyBoardEvent(board, { taskId, columnId, position, version }) ?? board;
    }
  }
  return board;
}
