import type {
  BoardColumnWithTasks,
  BoardResponse,
  BoardTask,
  TaskMovedEvent,
} from '@app/contracts';

/** What a `task:moved` event says about the card, without the board it names. */
export type BoardEvent = Pick<TaskMovedEvent, 'taskId' | 'columnId' | 'position' | 'version'>;

/**
 * A card on the loaded board. `version` is that of the picture the user sees and decides on, so a
 * move sends it. `placedVersion` is set when an event has put the card in a newer place, but
 * changes between the two versions are unknown (UL-299): the card has to be read again, and until
 * then the server refuses a move of it.
 */
type ShownTask = BoardTask & { placedVersion?: number };

const findTask = (board: BoardResponse, taskId: string): ShownTask | undefined =>
  board.columns.flatMap(({ tasks }) => tasks).find(({ id }) => id === taskId);

/** The board with this card in that column, where its key belongs; the other cards stay. */
function placeTask(board: BoardResponse, task: ShownTask, columnId: string): BoardResponse {
  const place = (column: BoardColumnWithTasks): BoardColumnWithTasks => {
    const others = column.tasks.filter(({ id }) => id !== task.id);
    if (column.id !== columnId) {
      return others.length === column.tasks.length ? column : { ...column, tasks: others };
    }
    // Keys compare byte-wise, and so do ASCII strings here.
    const next = others.findIndex(({ position }) => position > task.position);
    return { ...column, tasks: others.toSpliced(next === -1 ? others.length : next, 0, task) };
  };
  return { columns: board.columns.map(place) };
}

/** The card at its new place. Its version follows only when no change between them was missed. */
function movedTask(
  task: ShownTask,
  { position, version }: Pick<BoardEvent, 'position' | 'version'>,
): ShownTask {
  return version === task.version + 1
    ? { ...task, position, version }
    : { ...task, position, placedVersion: version };
}

/**
 * The board after a `task:moved` event (UL-299): the card stands in the column and at the position
 * the event names, everything else is untouched. An event that is not newer than the card changes
 * nothing and returns the same object: a late one, a repeated one, the echo of a move this tab has
 * already read. `undefined` when the board does not hold the task or the column: it has to be read
 * again. So it has after an event that skips a version, see `needsRead`.
 */
export function applyBoardEvent(
  board: BoardResponse,
  event: BoardEvent,
): BoardResponse | undefined {
  const task = findTask(board, event.taskId);
  if (!task) return undefined;
  if (event.version <= (task.placedVersion ?? task.version)) return board;
  if (!board.columns.some(({ id }) => id === event.columnId)) return undefined;
  return placeTask(board, movedTask(task, event), event.columnId);
}

/** Whether changes of this card are missing on the board: an event has skipped a version of it. */
export function needsRead(board: BoardResponse, taskId: string): boolean {
  return findTask(board, taskId)?.placedVersion !== undefined;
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
  const readTasks = new Map(
    read.columns.flatMap(({ tasks }) => tasks).map((task) => [task.id, task]),
  );
  const columnIds = new Set(read.columns.map(({ id }) => id));
  let board = read;
  for (const { id: columnId, tasks } of shown.columns) {
    for (const { id, position, version, placedVersion } of tasks as ShownTask[]) {
      const task = readTasks.get(id);
      // A card or a column the read does not have is gone.
      if (!task || !columnIds.has(columnId) || (placedVersion ?? version) <= task.version) continue;
      const kept =
        placedVersion === undefined
          ? // Every change up to this version was a move the board has followed.
            { ...task, position, version }
          : movedTask(task, { position, version: placedVersion });
      board = placeTask(board, kept, columnId);
    }
  }
  return board;
}
