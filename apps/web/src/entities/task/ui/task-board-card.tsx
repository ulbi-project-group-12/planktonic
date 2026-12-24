'use client';

import Link from 'next/link';
import type { Ref } from 'react';
import { Ban } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { BoardTask, TaskStatus } from '@app/contracts';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { TaskAssignee } from './task-assignee';
import { TaskDueDate } from './task-due-date';
import { TaskPriorityChip } from './task-priority-chip';

interface TaskBoardCardProps {
  task: BoardTask;
  /** The category of the column the task sits in: a finished task is never overdue. */
  columnCategory: TaskStatus;
  workspaceSlug: string;
  projectKey: string;
  /** The link element, for the feature that makes the card draggable. */
  ref?: Ref<HTMLAnchorElement>;
  /** Set while a change of the card waits for the server: the card is dimmed. */
  'aria-busy'?: boolean;
}

/**
 * A task on the kanban board (UL-294): the key, the title, the assignee, the priority and the
 * deadline. The card is a link, not a `div` with `onClick`: Enter and «open in a new tab» work
 * by themselves, and dragging (UL-296) is registered on the same element. A deadline is
 * shown only when the task has one — a muted «no deadline» on every card is noise.
 */
export function TaskBoardCard({
  task,
  columnCategory,
  workspaceSlug,
  projectKey,
  ref,
  'aria-busy': busy,
}: TaskBoardCardProps) {
  const t = useTranslations('task.blocked');
  const { blockedReason } = task;
  return (
    <Link
      ref={ref}
      aria-busy={busy}
      href={routes.task(workspaceSlug, projectKey, task.key)}
      className={cn(
        'flex flex-col gap-2 rounded-xl border border-line bg-surface p-3 outline-none',
        'aria-busy:opacity-60',
        'hover:border-line-strong focus-visible:ring-3 focus-visible:ring-brand-ring',
        Boolean(blockedReason) && 'border-warning hover:border-warning',
      )}
    >
      {/* UL-304: an icon and a word, not colour alone. The whole reason (up to 500 characters)
          is for a screen reader and the mouse tooltip only. */}
      {blockedReason ? (
        <span
          title={blockedReason}
          className="relative flex items-center gap-1 text-caption text-warning-hover dark:text-warning"
        >
          <Ban aria-hidden className="size-3.5 shrink-0" />
          {/* One hidden phrase, not word + «: reason»: a browser puts a space between the two.
              `relative` above keeps this absolute span inside the scrolling board. */}
          <span aria-hidden>{t('boardMark')}</span>
          <span className="sr-only">{t('boardMarkReason', { reason: blockedReason })}</span>
        </span>
      ) : null}
      <span className="font-mono text-caption text-brand-text">{task.key}</span>
      {/* A title can be one long word: wrap it anywhere, at most three lines on the card. */}
      <span className="line-clamp-3 text-body-s wrap-anywhere text-fg-primary">{task.title}</span>
      <span className="flex flex-wrap items-center justify-between gap-2">
        <TaskPriorityChip priority={task.priority} />
        <TaskAssignee assignee={task.assignee} className="text-caption" />
      </span>
      {task.dueAt !== null ? (
        <TaskDueDate
          task={{ dueAt: task.dueAt, status: columnCategory }}
          className="text-caption"
        />
      ) : null}
    </Link>
  );
}
