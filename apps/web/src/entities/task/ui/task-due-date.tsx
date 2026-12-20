'use client';

import { CircleAlert } from 'lucide-react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { cn } from '@/shared/lib';
import { dueAtTimeZone, isTaskOverdue } from '../model/due';
import { useMinuteClock } from '../model/minute-clock';

interface TaskDueDateProps {
  task: Pick<TaskResponse, 'dueAt' | 'status'>;
  className?: string;
}

/**
 * A task deadline in the reader's time zone (UL-279). An overdue deadline is marked by an icon
 * and the word «overdue», not by color alone (WCAG 1.4.1). The overdue state is re-checked once a
 * minute on one clock shared by every deadline on the page (UL-816), so a deadline passing while
 * the page is open turns overdue without a reload, and only that one re-renders.
 */
export function TaskDueDate({ task, className }: TaskDueDateProps) {
  const t = useTranslations('task');
  const format = useFormatter();
  const renderedAt = useNow();
  const overdue = useMinuteClock((now) => isTaskOverdue(task, now), renderedAt);

  if (task.dueAt === null) {
    return <span className={cn('text-fg-muted', className)}>{t('due.none')}</span>;
  }
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1',
        overdue ? 'font-semibold text-danger' : undefined,
        className,
      )}
    >
      {overdue ? <CircleAlert aria-hidden className="size-3.5 shrink-0" /> : null}
      <time dateTime={task.dueAt}>
        {format.dateTime(new Date(task.dueAt), 'dateTime', { timeZone: dueAtTimeZone() })}
      </time>
      {overdue ? <span>{t('due.overdue')}</span> : null}
    </span>
  );
}
