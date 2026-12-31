import type { BoardResponse, ListTasksResponse, TaskResponse, TaskStatus } from '@app/contracts';
import { applyTaskRead, findCard, withoutCard } from './apply-board-event';

/** A change of a task, as an event tells of it. */
export interface TaskChange {
  taskKey: string;
  version: number;
  /** The category of the column the task is in after the change, when the event names it. */
  status?: TaskStatus;
}

/**
 * What a list or a board needs to show a change (UL-909): nothing, the changed task alone, or
 * everything read again.
 */
export type TaskNeed = 'nothing' | 'task' | 'whole';

/** How the tasks of one kind of answer follow the changes. */
export interface TaskView<T> {
  need: (data: T, change: TaskChange) => TaskNeed;
  /**
   * The data with a task just read. The same object when it shows that version or a newer one;
   * `undefined` when the task alone is not enough. `isAnnounced`: a `task:updated` has named the
   * version that was read.
   */
  patch: (data: T, task: TaskResponse, isAnnounced: boolean) => T | undefined;
  without: (data: T, taskKey: string) => T;
}

/** A row of the list: what only the single-task answer has stays out of it. */
function toRow(task: TaskResponse): TaskResponse {
  const row = { ...task };
  delete row.sourceMessage;
  delete row.checklist;
  delete row.thread;
  delete row.files;
  return row;
}

/** The flat list, in the order of the numbers: any task has its place in it. */
export const listView: TaskView<ListTasksResponse> = {
  need: (tasks, { taskKey, version }) => {
    const shown = tasks.find(({ key }) => key === taskKey);
    return shown && shown.version >= version ? 'nothing' : 'task';
  },
  patch: (tasks, task) => {
    const index = tasks.findIndex(({ id }) => id === task.id);
    const shown = tasks[index];
    if (shown) return shown.version >= task.version ? tasks : tasks.with(index, toRow(task));
    const next = tasks.findIndex(({ number }) => number > task.number);
    return tasks.toSpliced(next === -1 ? tasks.length : next, 0, toRow(task));
  },
  without: (tasks, taskKey) => tasks.filter(({ key }) => key !== taskKey),
};

/**
 * The board. A single task does not say where in its column it stands, so a new card and one that
 * has changed columns need the whole board, unless `task:moved` puts the card there first.
 */
export const boardView: TaskView<BoardResponse> = {
  need: (board, { taskKey, version, status }) => {
    const found = findCard(board, taskKey);
    if (!found) return 'whole';
    const { card, column } = found;
    if (card.version >= version) return 'nothing';
    const isPlaceOlder = version > (card.placedVersion ?? card.version);
    return isPlaceOlder && status !== undefined && status !== column.category ? 'whole' : 'task';
  },
  patch: applyTaskRead,
  without: withoutCard,
};

/**
 * A list just read, with the tasks that were read alone while it was on its way (UL-909): the
 * answer may predate their changes. Numbers only grow and tasks are never deleted, so a shown task
 * above every number of the answer was created after it.
 */
export function keepNewerTasks(
  shown: ListTasksResponse | undefined,
  read: ListTasksResponse,
): ListTasksResponse {
  if (!shown) return read;
  const shownById = new Map(shown.map((task) => [task.id, task]));
  const last = read.at(-1)?.number ?? 0;
  return [
    ...read.map((task) => {
      const known = shownById.get(task.id);
      return known && known.version > task.version ? known : task;
    }),
    ...shown.filter(({ number }) => number > last),
  ];
}
