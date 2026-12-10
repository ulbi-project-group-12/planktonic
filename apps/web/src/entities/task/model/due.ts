import type { TaskResponse } from '@app/contracts';

/**
 * Whether a task missed its deadline (UL-279). The deadline is an instant, so this is a plain
 * comparison with the current moment — no calendar day and no time zone is involved; the zone
 * only matters for formatting. A finished task is never overdue, whatever its deadline.
 */
export function isTaskOverdue(
  task: Pick<TaskResponse, 'dueAt' | 'status'>,
  now: Date = new Date(),
): boolean {
  if (task.dueAt === null || task.status === 'DONE') return false;
  return Date.parse(task.dueAt) < now.getTime();
}

/**
 * The zone to format a deadline in: the browser's. Without it next-intl formats in the zone the
 * server rendered the provider with (UTC in a container), while the deadline picker works in the
 * browser's zone, and the two would disagree. Use as `format.dateTime(d, 'dateTime', { timeZone })`.
 */
export function dueAtTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
