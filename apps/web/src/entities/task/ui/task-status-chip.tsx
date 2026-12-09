import { useTranslations } from 'next-intl';
import type { TaskStatus } from '@app/contracts';
import { Chip, type ChipFill, type ChipPalette } from '@/shared/ui';

const statusTranslationKey: Record<TaskStatus, 'todo' | 'inProgress' | 'review' | 'done'> = {
  TODO: 'todo',
  IN_PROGRESS: 'inProgress',
  REVIEW: 'review',
  DONE: 'done',
};

const statusPresentation: Record<
  TaskStatus,
  { fill: ChipFill; palette: ChipPalette; dot: boolean }
> = {
  TODO: { fill: 'neutral', palette: 'brand', dot: false },
  IN_PROGRESS: { fill: 'subtle', palette: 'info', dot: true },
  REVIEW: { fill: 'subtle', palette: 'warning', dot: true },
  DONE: { fill: 'subtle', palette: 'success', dot: true },
};

interface TaskStatusChipProps {
  status: TaskStatus;
  className?: string;
}

/**
 * The one visual voice of a task status (UL-284 reviewer note): a chip colored after the
 * status semantics — neutral grey for not started, blue in progress, amber in review,
 * green when done. Shared by the task table, the task card and the message plaque so the
 * interface speaks one visual language.
 */
export function TaskStatusChip({ status, className }: TaskStatusChipProps) {
  const t = useTranslations('task');
  const { fill, palette, dot } = statusPresentation[status];
  return (
    <Chip fill={fill} palette={palette} dot={dot} className={className}>
      {t(`status.${statusTranslationKey[status]}`)}
    </Chip>
  );
}
