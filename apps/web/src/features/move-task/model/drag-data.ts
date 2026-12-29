import type { DropPlace } from '../lib/move-target';

/** What a dragged card carries. A symbol key: no other draggable of the app can pass for it. */
const boardTask = Symbol('board-task');

export interface TaskDragData {
  /** The board the card was picked up on: a column of another board refuses it. */
  boardId: string;
  taskId: string;
  /** To name the card if it has left the board by the time it is dropped. */
  taskKey: string;
  /** Where it stood in that column then: another key means somebody else has reordered it since. */
  position: string;
  /** Its version then: the same one later means that nobody has changed the card since. */
  version: number;
  /**
   * Set once the card has left the column it was picked up in, also if it has come back since:
   * somebody else moved or removed it during the drag, or a move of this tab has failed and the
   * card went back (UL-298).
   */
  leftColumn: boolean;
}

export function toDragData(data: TaskDragData): Record<string | symbol, unknown> {
  return { [boardTask]: data };
}

export function readDragData(data: Record<string | symbol, unknown>): TaskDragData | undefined {
  return data[boardTask] as TaskDragData | undefined;
}

/** What a card under the pointer adds to a drop: which card, and which half of it. */
const dropPlace = Symbol('drop-place');

export type DropNextTo = NonNullable<DropPlace['nextTo']>;

export function toDropPlace(place: DropNextTo): Record<string | symbol, unknown> {
  return { [dropPlace]: place };
}

export function readDropPlace(data: Record<string | symbol, unknown>): DropNextTo | undefined {
  return data[dropPlace] as DropNextTo | undefined;
}
