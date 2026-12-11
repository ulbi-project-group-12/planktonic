'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useTaskMention } from '../api/task-mentions';
import { TaskStatusChip } from './task-status-chip';

interface TaskMentionLinkProps {
  workspaceSlug: string;
  projectKey: string;
  taskKey: string;
  /** The task card address the message text plugin built for the key. */
  href: string;
  /** The key as it stands in the text. */
  children: ReactNode;
}

const linkClassName =
  'text-brand-primary underline break-all hover:opacity-80 dark:text-brand-text';

/**
 * A task key in a message (UL-291): the link to the card with the task title and its current
 * status. While the status loads, or when it cannot be read, it is the plain link of UL-290. A
 * key that names no task the reader may see — missing and hidden look the same — stays text, so
 * neither the title nor the status of a hidden task reaches the screen.
 */
export function TaskMentionLink({
  workspaceSlug,
  projectKey,
  taskKey,
  href,
  children,
}: TaskMentionLinkProps) {
  const mention = useTaskMention(workspaceSlug, projectKey, taskKey);

  if (mention.data === null) return <span>{children}</span>;
  if (mention.data === undefined) {
    return (
      <Link href={href} data-task-key={taskKey} className={linkClassName}>
        {children}
      </Link>
    );
  }
  const { title, status } = mention.data;
  return (
    <span className="inline-flex max-w-full items-baseline gap-1 align-baseline">
      <Link href={href} data-task-key={taskKey} title={title} className={linkClassName}>
        {children}
        <span className="sr-only">{` ${title}`}</span>
      </Link>
      <span
        aria-hidden
        className="max-w-60 truncate text-fg-secondary"
        data-testid="task-mention-title"
      >
        {title}
      </span>
      <TaskStatusChip status={status} className="h-5 shrink-0 self-center px-2" />
    </span>
  );
}
