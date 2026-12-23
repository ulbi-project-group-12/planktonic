'use client';

import type { ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { TaskPrioritySchema, TaskStatusSchema } from '@app/contracts';
import { dueAtTimeZone, priorityTranslationKey, TaskStatusChip } from '@/entities/task';

/** Labels of the fields a history row can name; each has a `task.history.fields.*` message. */
type FieldLabel = 'title' | 'description' | 'status' | 'assignee' | 'priority' | 'due' | 'blocked';

/** How one history row of a kind looks. */
interface TaskEventKind {
  /** The field the row names. */
  label: FieldLabel;
  /**
   * `block` shows the old and the new value one under the other (long text such as the
   * description); `inline` shows them on one line, `old → new`.
   */
  layout: 'inline' | 'block';
  /** Renders one non-empty value; without it the saved text is shown as it is. */
  Value?: (props: { value: string }) => ReactNode;
}

function StatusValue({ value }: { value: string }) {
  // Older status events may carry the column category rather than a column name: show those as
  // the same chip as the card, and any other saved text (a custom column's name) as it is.
  const status = TaskStatusSchema.safeParse(value);
  return status.success ? <TaskStatusChip status={status.data} /> : value;
}

function PriorityValue({ value }: { value: string }) {
  const t = useTranslations('task.priority');
  // The api saves the English label (`High`): show it in the reader's language.
  const priority = TaskPrioritySchema.safeParse(value.toUpperCase());
  return priority.success ? t(priorityTranslationKey[priority.data]) : value;
}

/** A calendar day, possibly saved as UTC midnight (what a `Date` column serializes to). */
const DATE_ONLY = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.000)?Z)?$/;
/** A full ISO 8601 timestamp; anything looser (`'5'`) is not reformatted as a date. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** How the api saves a deadline in a `DUE_AT` event: `2026-12-20 15:00 UTC`. */
const STORED_DUE_AT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/;

function DueValue({ value }: { value: string }) {
  const format = useFormatter();
  // A due date is a calendar day: read it as UTC midnight and print it in UTC, so a reader west
  // of Greenwich does not see the day before.
  const day = DATE_ONLY.exec(value)?.[1];
  if (day !== undefined) {
    const midnight = new Date(`${day}T00:00:00Z`);
    return Number.isNaN(midnight.getTime())
      ? value
      : format.dateTime(midnight, { dateStyle: 'medium', timeZone: 'UTC' });
  }
  // A deadline is saved as `… UTC`: an instant, shown in the reader's zone like on the card.
  const instant = STORED_DUE_AT.test(value)
    ? `${value.slice(0, 10)}T${value.slice(11, 16)}:00Z`
    : value;
  if (!ISO_DATE_TIME.test(instant)) return value;
  const date = new Date(instant);
  return Number.isNaN(date.getTime())
    ? value
    : format.dateTime(date, 'dateTime', { timeZone: dueAtTimeZone() });
}

/**
 * Every kind the history knows how to draw. A new kind (UL-304 blocking, UL-329 GitHub
 * transitions, …) is one entry here plus its field label; a kind missing from this table still
 * renders, under a generic label, so a newer server never breaks an older client.
 */
export const TASK_EVENT_KINDS: Readonly<Record<string, TaskEventKind>> = {
  TITLE: { label: 'title', layout: 'inline' },
  DESCRIPTION: { label: 'description', layout: 'block' },
  STATUS: { label: 'status', layout: 'inline', Value: StatusValue },
  ASSIGNEE: { label: 'assignee', layout: 'inline' },
  PRIORITY: { label: 'priority', layout: 'inline', Value: PriorityValue },
  DUE_AT: { label: 'due', layout: 'inline', Value: DueValue },
  BLOCKED: { label: 'blocked', layout: 'block' },
};

interface EventValueProps {
  value: string | null;
  kind: TaskEventKind | undefined;
}

function EventValue({ value, kind }: EventValueProps) {
  const t = useTranslations('task.history');
  if (value === null || value === '') {
    return <span className="text-fg-secondary italic">{t('noValue')}</span>;
  }
  const Value = kind?.Value;
  return Value ? <Value value={value} /> : value;
}

interface TaskEventRowProps {
  kind: string;
  before: string | null;
  after: string | null;
}

/** One field change inside a history group: «field: old → new». */
export function TaskEventRow({ kind: kindName, before, after }: TaskEventRowProps) {
  const t = useTranslations('task.history');
  // `kind` is an open server string: `constructor` or `__proto__` must not resolve to a member
  // of Object.prototype.
  const kind = Object.hasOwn(TASK_EVENT_KINDS, kindName) ? TASK_EVENT_KINDS[kindName] : undefined;
  const label = kind ? t(`fields.${kind.label}`) : t('fields.unknown', { kind: kindName });

  if (kind?.layout === 'block') {
    return (
      <li className="flex flex-col gap-1">
        <span className="font-medium">{label}</span>
        <div className="flex flex-col gap-1 border-l-2 border-line pl-3">
          <span className="text-caption text-fg-secondary">{t('before')}</span>
          <p className="line-clamp-4 whitespace-pre-wrap wrap-anywhere text-fg-secondary">
            <EventValue value={before} kind={kind} />
          </p>
          <span className="text-caption text-fg-secondary">{t('after')}</span>
          <p className="line-clamp-4 whitespace-pre-wrap wrap-anywhere">
            <EventValue value={after} kind={kind} />
          </p>
        </div>
      </li>
    );
  }

  return (
    <li className="relative flex flex-wrap items-center gap-x-2 gap-y-1 wrap-anywhere">
      <span className="font-medium">{label}:</span>
      <span className="text-fg-secondary">
        <EventValue value={before} kind={kind} />
      </span>
      <span aria-hidden className="text-fg-muted">
        →
      </span>
      <span className="sr-only">{t('changedTo')}</span>
      <span>
        <EventValue value={after} kind={kind} />
      </span>
    </li>
  );
}
