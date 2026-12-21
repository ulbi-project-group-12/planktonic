/** What a dragged card carries. A symbol key: no other draggable of the app can pass for it. */
const boardTask = Symbol('board-task');

export interface TaskDragData {
  /** The board the card was picked up on: a column of another board refuses it. */
  boardId: string;
  taskId: string;
  /** To name the card if it has left the board by the time it is dropped. */
  taskKey: string;
  /** The column at pickup, to notice that somebody else moved the card during the drag. */
  fromColumnId: string;
}

export function toDragData(data: TaskDragData): Record<string | symbol, unknown> {
  return { [boardTask]: data };
}

export function readDragData(data: Record<string | symbol, unknown>): TaskDragData | undefined {
  return data[boardTask] as TaskDragData | undefined;
}
