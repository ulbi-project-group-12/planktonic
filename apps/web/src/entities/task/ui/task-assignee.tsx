import { useTranslations } from 'next-intl';
import type { TaskPerson } from '@app/contracts';
import { Avatar, Typography } from '@/shared/ui';
import { cn } from '@/shared/lib';

interface TaskAssigneeProps {
  assignee: TaskPerson | null;
  className?: string;
}

/**
 * The assignee of a task (UL-278): avatar and name, or a muted «Unassigned». One look for the
 * task card and the project task list.
 */
export function TaskAssignee({ assignee, className }: TaskAssigneeProps) {
  const t = useTranslations('task');
  if (assignee === null) {
    return (
      <Typography as="span" color="text-secondary" className={className}>
        {t('assignee.none')}
      </Typography>
    );
  }
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-2', className)}>
      {/* The initials repeat the name next to them: a screen reader would read «AL Ann Lee». */}
      <span aria-hidden className="contents">
        <Avatar name={assignee.name} size="s" />
      </span>
      <Typography as="span" className="truncate">
        {assignee.name}
      </Typography>
    </span>
  );
}
