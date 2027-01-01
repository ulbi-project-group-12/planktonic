'use client';

import { useId } from 'react';
import { useTranslations } from 'next-intl';
import { type TaskPriority, TaskPrioritySchema } from '@app/contracts';
import { priorityTranslationKey } from '@/entities/task';
import { Select, Typography } from '@/shared/ui';

interface TaskPriorityFieldProps {
  priority: TaskPriority;
  disabled?: boolean;
  onChange: (priority: TaskPriority) => void;
}

/** Priority picker of the task card (UL-279). */
export function TaskPriorityField({ priority, disabled, onChange }: TaskPriorityFieldProps) {
  const t = useTranslations('task');
  const labelId = useId();
  const options = TaskPrioritySchema.options.map((value) => ({
    value,
    label: t(`priority.${priorityTranslationKey[value]}`),
  }));

  return (
    <div className="flex max-w-full flex-col items-center gap-1 text-center">
      <Typography id={labelId} size="caption" color="text-secondary">
        {t('view.priority')}
      </Typography>
      <Select
        className="w-36 max-w-full"
        aria-labelledby={labelId}
        options={options}
        value={[priority]}
        disabled={disabled}
        onValueChange={([next]) => {
          const parsed = TaskPrioritySchema.safeParse(next);
          if (parsed.success && parsed.data !== priority) onChange(parsed.data);
        }}
      />
    </div>
  );
}
