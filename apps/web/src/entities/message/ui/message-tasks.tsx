import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ListChecks } from 'lucide-react';
import type { MessageTask, TaskStatus } from '@app/contracts';
import { routes } from '@/shared/config';

interface MessageTasksProps {
  workspaceSlug: string;
  tasks: readonly MessageTask[];
}

function statusLabel(t: ReturnType<typeof useTranslations<'task'>>, status: TaskStatus): string {
  switch (status) {
    case 'IN_PROGRESS':
      return t('status.inProgress');
    case 'REVIEW':
      return t('status.review');
    case 'DONE':
      return t('status.done');
    default:
      return t('status.todo');
  }
}

/**
 * The plaques of the tasks created from a message (UL-284): one row per task with its key,
 * title and status, the whole row linking to the task card. The server attaches only the tasks
 * the reader may see, so the component renders what it is given — no access logic of its own.
 */
export function MessageTasks({ workspaceSlug, tasks }: MessageTasksProps) {
  const t = useTranslations('task');
  if (tasks.length === 0) return null;
  return (
    <div className="mt-1 flex flex-col items-start gap-1">
      {tasks.map((task) => (
        <Link
          key={task.key}
          href={routes.task(workspaceSlug, task.projectKey, task.key)}
          className="flex h-7 max-w-full items-center gap-2 rounded-button border border-line bg-surface px-2 text-caption text-fg-secondary transition-colors hover:bg-sunken focus-visible:ring-2 focus-visible:ring-brand-ring"
        >
          <ListChecks className="size-3.5 shrink-0 text-fg-muted" aria-hidden />
          <span className="shrink-0 font-bold text-fg-primary">{task.key}</span>
          <span className="truncate">{task.title}</span>
          <span className="shrink-0 text-fg-muted" data-slot="task-status">
            {statusLabel(t, task.status)}
          </span>
        </Link>
      ))}
    </div>
  );
}
