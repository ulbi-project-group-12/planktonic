import {
  type BoardColumnWithTasks,
  type BoardResponse,
  type BoardTask,
  type TaskPriority,
  TaskPrioritySchema,
} from '@app/contracts';
import { isTaskOverdue } from '@/entities/task';

/** The filters of a project board (UL-302): what they are, their address and what they let through. */

export const DUE_FILTERS = ['overdue', 'today', 'week', 'none'] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

/** The assignee filter for cards with nobody on them. */
export const NO_ASSIGNEE = 'none';

export interface BoardFilters {
  /** A user id or `NO_ASSIGNEE`; `undefined` is everyone. */
  assignee: string | undefined;
  /** From low to urgent; empty is every priority. */
  priorities: TaskPriority[];
  due: DueFilter | undefined;
}

export const NO_FILTERS: BoardFilters = { assignee: undefined, priorities: [], due: undefined };

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

/** In a fixed order; all of them filter nothing, which is the same as none. */
export function inPriorityOrder(priorities: readonly string[]): TaskPriority[] {
  const chosen = TaskPrioritySchema.options.filter((priority) => priorities.includes(priority));
  return chosen.length === TaskPrioritySchema.options.length ? [] : chosen;
}

/** `?assignee=<id>|none&priority=HIGH,URGENT&due=week`. A value nobody knows is ignored. */
export function parseBoardFilters(params: Pick<URLSearchParams, 'get'>): BoardFilters {
  const assignee = params.get('assignee') ?? '';
  const due = params.get('due');
  return {
    assignee: assignee === NO_ASSIGNEE || UUID.test(assignee) ? assignee.toLowerCase() : undefined,
    priorities: inPriorityOrder(params.get('priority')?.split(',') ?? []),
    due: DUE_FILTERS.find((value) => value === due),
  };
}

/** The query of the address with these filters; the other parameters of `current` stay. */
export function boardFiltersQuery(filters: BoardFilters, current: string): string {
  const params = new URLSearchParams(current);
  const priorities = inPriorityOrder(filters.priorities).join(',');
  for (const [name, value] of [
    ['assignee', filters.assignee],
    ['priority', priorities],
    ['due', filters.due],
  ] as const) {
    if (value) params.set(name, value);
    else params.delete(name);
  }
  return params.toString();
}

export function hasBoardFilters({ assignee, priorities, due }: BoardFilters): boolean {
  return assignee !== undefined || priorities.length > 0 || due !== undefined;
}

const DAY = 86_400_000;
const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** The calendar day of an instant in the zone, as a number of days since 1970-01-01. */
function dayNumber(instant: number, timeZone: string): number {
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    });
    dayFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((found) => found.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day')) / DAY;
}

/** Monday to Sunday in every language. Day 0 was a Thursday. */
function mondayOf(day: number): number {
  return day - ((day + 3) % 7);
}

/**
 * Whether a card passes every filter. «Overdue» is exactly what the card marks as overdue, so it
 * takes the column the card is drawn in: a finished task never is. Days and weeks are those of
 * `timeZone`, which has to be the zone the card writes its deadline in (`dueAtTimeZone`).
 */
export function matchesBoardFilters(
  task: Pick<BoardTask, 'assignee' | 'priority' | 'dueAt'>,
  column: Pick<BoardColumnWithTasks, 'category'>,
  { assignee, priorities, due }: BoardFilters,
  now: Date,
  timeZone: string,
): boolean {
  if (assignee !== undefined && (task.assignee?.id ?? NO_ASSIGNEE) !== assignee) return false;
  if (priorities.length > 0 && !priorities.includes(task.priority)) return false;
  if (due === undefined) return true;
  if (due === 'none') return task.dueAt === null;
  if (due === 'overdue') {
    return isTaskOverdue({ dueAt: task.dueAt, status: column.category }, now);
  }
  if (task.dueAt === null) return false;
  const day = dayNumber(Date.parse(task.dueAt), timeZone);
  const today = dayNumber(now.getTime(), timeZone);
  return due === 'today' ? day === today : mondayOf(day) === mondayOf(today);
}

/**
 * The first instant of the next day in the zone. Searched for, not added up: a day with a clock
 * change is not 24 hours long, and some zones skip midnight itself.
 */
export function nextDayStart(now: Date, timeZone: string): number {
  const today = dayNumber(now.getTime(), timeZone);
  let before = now.getTime();
  let after = before + 2 * DAY;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (dayNumber(middle, timeZone) > today) after = middle;
    else before = middle;
  }
  return after;
}

/**
 * The instants at which the due filter lets through other cards: the one passed last and the next
 * one. Between the two the filter answers the same for every moment, so the last one stands for
 * «now» (`useDueClock`).
 */
export function dueBorders(
  board: BoardResponse | undefined,
  due: DueFilter | undefined,
  now: number,
  timeZone: string,
): { last: number; next: number | undefined } {
  if (due === 'today' || due === 'week') {
    const next = nextDayStart(new Date(now), timeZone);
    // The last millisecond of today is as much today as any other.
    return { last: next - 1, next };
  }
  let last = 0;
  let next: number | undefined;
  if (due !== 'overdue') return { last, next };
  for (const { tasks } of board?.columns ?? []) {
    for (const { dueAt } of tasks) {
      if (dueAt === null) continue;
      // Overdue is strictly after the deadline. Also of a finished column: its card may come back.
      const border = Date.parse(dueAt) + 1;
      if (border > now) next = Math.min(border, next ?? border);
      else last = Math.max(last, border);
    }
  }
  return { last, next };
}
