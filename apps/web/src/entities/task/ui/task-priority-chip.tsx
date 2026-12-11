import { useTranslations } from 'next-intl';
import type { TaskPriority } from '@app/contracts';
import { Chip, type ChipFill, type ChipPalette } from '@/shared/ui';

const priorityTranslationKey: Record<TaskPriority, 'low' | 'medium' | 'high' | 'urgent'> = {
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  URGENT: 'urgent',
};

const priorityPresentation: Record<TaskPriority, { fill: ChipFill; palette: ChipPalette }> = {
  LOW: { fill: 'neutral', palette: 'brand' },
  MEDIUM: { fill: 'subtle', palette: 'info' },
  HIGH: { fill: 'subtle', palette: 'warning' },
  URGENT: { fill: 'subtle', palette: 'danger' },
};

interface TaskPriorityChipProps {
  priority: TaskPriority;
  className?: string;
}

/** The visual voice of a task priority (UL-279), shared by the task list and the card. */
export function TaskPriorityChip({ priority, className }: TaskPriorityChipProps) {
  const t = useTranslations('task');
  const { fill, palette } = priorityPresentation[priority];
  return (
    <Chip fill={fill} palette={palette} className={className}>
      {t(`priority.${priorityTranslationKey[priority]}`)}
    </Chip>
  );
}

export { priorityTranslationKey };
