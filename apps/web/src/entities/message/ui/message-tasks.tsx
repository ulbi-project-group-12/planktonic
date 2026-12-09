import Link from 'next/link';
import { ListChecks } from 'lucide-react';
import type { MessageTask } from '@app/contracts';
import { TaskStatusChip } from '@/entities/task/@x/message';
import { routes } from '@/shared/config';

interface MessageTasksProps {
  workspaceSlug: string;
  tasks: readonly MessageTask[];
}

/**
 * The plaques of the tasks created from a message (UL-284): one row per task with its key,
 * title and status, the whole row linking to the task card. The server attaches only the tasks
 * the reader may see, so the component renders what it is given — no access logic of its own.
 */
export function MessageTasks({ workspaceSlug, tasks }: MessageTasksProps) {
  if (tasks.length === 0) return null;
  return (
    <div className="mt-1 flex flex-col items-start gap-1">
      {tasks.map((task) => (
        <Link
          key={task.key}
          href={routes.task(workspaceSlug, task.projectKey, task.key)}
          className="flex h-8 max-w-full items-center gap-2 rounded-button border border-line bg-surface px-2 text-caption text-fg-secondary transition-colors hover:bg-sunken focus-visible:ring-2 focus-visible:ring-brand-ring"
        >
          <ListChecks className="size-3.5 shrink-0 text-fg-muted" aria-hidden />
          <span className="shrink-0 font-bold text-fg-primary">{task.key}</span>
          <span className="truncate">{task.title}</span>
          <TaskStatusChip status={task.status} className="h-5 shrink-0 px-2" />
        </Link>
      ))}
    </div>
  );
}
