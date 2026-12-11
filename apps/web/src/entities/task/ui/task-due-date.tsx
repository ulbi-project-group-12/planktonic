'use client';

import { CircleAlert } from 'lucide-react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { cn } from '@/shared/lib';
import { dueAtTimeZone, isTaskOverdue } from '../model/due';

interface TaskDueDateProps {
  task: Pick<TaskResponse, 'dueAt' | 'status'>;
  className?: string;
}

/**
 * A task deadline in the reader's time zone (UL-279). An overdue deadline is marked by an icon
 * and the word «overdue», not by color alone (WCAG 1.4.1). `useNow` re-renders once a minute,
 * so a deadline passing while the page is open turns overdue without a reload.
 */
export function TaskDueDate({ task, className }: TaskDueDateProps) {
  const t = useTranslations('task');
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });

  if (task.dueAt === null) {
    return <span className={cn('text-fg-muted', className)}>{t('due.none')}</span>;
  }
  const overdue = isTaskOverdue(task, now);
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
