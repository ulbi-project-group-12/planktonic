import type { BoardColumn, TaskResponse, UpdateTaskRequest } from '@app/contracts';

/** A field of the task `PATCH` body: everything but the optimistic `version`. */
export type TaskPatchKey = Exclude<keyof UpdateTaskRequest, 'version'>;

/**
 * The value one field of the `PATCH` body takes. `null` stays where the body allows it: it clears
 * a nullable field (the assignee, UL-278; `dueAt: null` removes the deadline, UL-279); only
 * «absent» is not a value.
 */
export type TaskPatchValue<K extends TaskPatchKey> = Exclude<UpdateTaskRequest[K], undefined>;

/**
 * How one editable card field maps between the task the card shows and the `PATCH` body. The
 * mutation hook is generic over this description, so a new field (assignee, priority, due date,
 * status, checklist — UL-278–UL-281) adds one config next to these and reuses the hook as is.
 *
 * - `key` — the `PATCH` body key the value is sent under.
 * - `read` — the field's value in a task response (the request key and the response shape may
 *   differ: `assigneeId` in the body, `assignee: { id, name }` in the response).
 * - `apply` — the task with the field set to `value`: the optimistic card state.
 * - `restore` — the task with the field taken over whole from `source`, a task the server sent:
 *   the rollback. The response may carry more than the body (the column, the person), and a
 *   config built over known columns or people may not know the one the server sent.
 * - `equals` — when two values are the same edit; `Object.is` when omitted. Values must be
 *   compared after the client-side normalization the server applies too (trimmed text).
 */
export interface TaskFieldConfig<K extends TaskPatchKey> {
  key: K;
  read: (task: TaskResponse) => TaskPatchValue<K>;
  apply: (task: TaskResponse, value: TaskPatchValue<K>) => TaskResponse;
  restore: (task: TaskResponse, source: TaskResponse) => TaskResponse;
  equals?: (a: TaskPatchValue<K>, b: TaskPatchValue<K>) => boolean;
}

export const taskTitleField: TaskFieldConfig<'title'> = {
  key: 'title',
  read: (task) => task.title,
  apply: (task, title) => ({ ...task, title }),
  restore: (task, { title }) => ({ ...task, title }),
};

export const taskDescriptionField: TaskFieldConfig<'description'> = {
  key: 'description',
  read: (task) => task.description,
  apply: (task, description) => ({ ...task, description }),
  restore: (task, { description }) => ({ ...task, description }),
};

/**
 * The status of the card (UL-280): the body carries the column id, the response the whole column.
 * The optimistic card needs the chosen column's name and category, so the config is built over
 * the project's columns; a column it does not know keeps the task as it is.
 */
export function taskStatusField(columns: readonly BoardColumn[]): TaskFieldConfig<'columnId'> {
  return {
    key: 'columnId',
    read: (task) => task.column.id,
    apply: (task, columnId) => {
      const column = columns.find((item) => item.id === columnId);
      return column ? { ...task, status: column.category, column } : task;
    },
    restore: (task, { status, column }) => ({ ...task, status, column }),
  };
}
/** UL-279: task urgency. */
export const taskPriorityField: TaskFieldConfig<'priority'> = {
  key: 'priority',
  read: (task) => task.priority,
  apply: (task, priority) => ({ ...task, priority }),
  restore: (task, { priority }) => ({ ...task, priority }),
};

/**
 * UL-279: the deadline, an ISO instant or `null`. The server answers in canonical UTC, so two
 * spellings of one instant are the same edit, not a conflict.
 */
export const taskDueAtField: TaskFieldConfig<'dueAt'> = {
  key: 'dueAt',
  read: (task) => task.dueAt,
  apply: (task, dueAt) => ({ ...task, dueAt }),
  restore: (task, { dueAt }) => ({ ...task, dueAt }),
  equals: (a, b) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b)),
};

/** UL-304: why the task is blocked, `null` when it is not. */
export const taskBlockedReasonField: TaskFieldConfig<'blockedReason'> = {
  key: 'blockedReason',
  read: (task) => task.blockedReason,
  apply: (task, blockedReason) => ({ ...task, blockedReason }),
  restore: (task, { blockedReason }) => ({ ...task, blockedReason }),
};
