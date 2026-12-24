import type { TaskPriority, UpdateTaskRequest } from '@app/contracts';
import type { Prisma } from '../../generated/prisma/client.js';

export interface TaskPatchData {
  title?: string;
  description?: string;
  priority?: TaskPriority;
  dueAt?: Date | null;
  blockedReason?: string | null;
}

/** The stored task fields a patch compares against. */
export interface TaskPatchSource {
  title: string;
  description: string;
  priority: TaskPriority;
  dueAt: Date | null;
  blockedReason: string | null;
}

/**
 * A field value in canonical form: what is compared with the stored row and written raw into
 * the event. Deadlines are canonical ISO strings in UTC, so two spellings of one instant compare
 * equal and the patch is a no-op.
 */
export type TaskPatchValue = string | null;

/** `before` / `after` of a task event, as stored in `task_events`. */
export interface TaskEventPayload {
  before: Prisma.InputJsonValue;
  after: Prisma.InputJsonValue;
}

export interface TaskPatchField {
  key: 'title' | 'description' | 'priority' | 'dueAt' | 'blockedReason';
  eventKind: 'TITLE' | 'DESCRIPTION' | 'PRIORITY' | 'DUE_AT' | 'BLOCKED';
  /** The requested value in canonical form; defaults to `input[key]`. */
  read?(input: UpdateTaskRequest): TaskPatchValue | undefined;
  current(task: TaskPatchSource): TaskPatchValue;
  write(value: TaskPatchValue): TaskPatchData;
  /** The event payload; defaults to the raw values themselves. */
  event?(before: TaskPatchValue, after: TaskPatchValue): TaskEventPayload;
}

/**
 * Jira-changelog payload (UL-279): the raw value for machines (`from` / `to`) next to a display
 * string (`fromString` / `toString`), so the history (UL-282) can render a change without
 * resolving or formatting anything that might have changed since.
 */
function changelogEvent(
  display: (value: string) => string,
): (before: TaskPatchValue, after: TaskPatchValue) => TaskEventPayload {
  return (before, after) => ({
    before: { from: before, fromString: before === null ? null : display(before) },
    after: { to: after, toString: after === null ? null : display(after) },
  });
}

const PRIORITY_LABEL: Record<TaskPriority, string> = {
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  URGENT: 'Urgent',
};

/** `2026-12-20 15:00 UTC`: the stored string cannot know the reader's zone, so it names UTC. */
export function formatDueAt(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export const TASK_PATCH_FIELDS: readonly TaskPatchField[] = [
  {
    key: 'title',
    eventKind: 'TITLE',
    current: (task) => task.title,
    write: (title: string) => ({ title }),
  },
  {
    key: 'description',
    eventKind: 'DESCRIPTION',
    current: (task) => task.description,
    write: (description: string) => ({ description }),
  },
  {
    key: 'priority',
    eventKind: 'PRIORITY',
    current: (task) => task.priority,
    write: (priority: TaskPriority) => ({ priority }),
    event: changelogEvent((priority) => PRIORITY_LABEL[priority as TaskPriority]),
  },
  {
    key: 'dueAt',
    eventKind: 'DUE_AT',
    // Any offset in, canonical UTC milliseconds out — the column's own precision.
    read: (input) =>
      input.dueAt === undefined || input.dueAt === null
        ? input.dueAt
        : new Date(input.dueAt).toISOString(),
    current: (task) => task.dueAt?.toISOString() ?? null,
    write: (dueAt) => ({ dueAt: dueAt === null ? null : new Date(dueAt) }),
    event: changelogEvent(formatDueAt),
  },
  {
    // UL-304: the event keeps both texts; unblocking has `after: null`.
    key: 'blockedReason',
    eventKind: 'BLOCKED',
    current: (task) => task.blockedReason,
    write: (blockedReason) => ({ blockedReason }),
  },
];
