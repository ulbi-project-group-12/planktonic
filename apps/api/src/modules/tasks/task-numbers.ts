// UL-412: numbers about tasks that the database counts and the model only words. Not a contract
// yet: no route returns them.

export interface TaskRef {
  id: string;
  /** The composite key, `ABC-12`. */
  key: string;
  title: string;
  assigneeId: string | null;
}

export interface ClosedTaskRef extends TaskRef {
  closedAt: Date;
}

export interface BlockedTaskRef extends TaskRef {
  reason: string;
  /** When the task last became blocked; null when no event records it. */
  blockedSince: Date | null;
}

/** `count` is the full number; `tasks` holds the newest {@link TASK_NUMBERS_LIST_MAX} of them. */
export interface CountedTasks<T extends TaskRef> {
  count: number;
  tasks: T[];
}

export interface TaskNumbers {
  closed: CountedTasks<ClosedTaskRef>;
  blockers: CountedTasks<BlockedTaskRef>;
}

export const TASK_NUMBERS_LIST_MAX = 50;
/** The longest calendar quarter is 92 days; the day of slack holds a clock change in any zone. */
export const TASK_NUMBERS_PERIOD_MAX_DAYS = 93;
