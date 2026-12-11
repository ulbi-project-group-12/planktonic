'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { TaskDueDate } from '@/entities/task';
import { Button, Input, Typography } from '@/shared/ui';
import { dueAtToLocalInput, localInputToDueAt } from '../model/due-input';

interface TaskDueFieldProps {
  task: Pick<TaskResponse, 'dueAt' | 'status'>;
  disabled?: boolean;
  onChange: (dueAt: string | null) => void;
}

/**
 * Deadline of the task card (UL-279): the formatted deadline (overdue marked), a local
 * date-and-time picker that saves when it loses focus or on Enter, and «Remove» to clear it.
 */
export function TaskDueField({ task, disabled, onChange }: TaskDueFieldProps) {
  const t = useTranslations('task');
  const inputId = useId();
  const stored = dueAtToLocalInput(task.dueAt);
  // The draft follows the stored value until the reader starts typing; a server answer that
  // changes the deadline (a 409, another tab) resets it.
  const [draft, setDraft] = useState<{ base: string; value: string } | null>(null);
  const value = draft !== null && draft.base === stored ? draft.value : stored;

  const commit = () => {
    setDraft(null);
    if (value === stored) return;
    // An emptied field removes the deadline, like «Remove».
    if (value === '') {
      if (task.dueAt !== null) onChange(null);
      return;
    }
    const dueAt = localInputToDueAt(value);
    if (dueAt !== undefined && dueAt !== task.dueAt) onChange(dueAt);
  };

  return (
    <div className="flex flex-col items-center gap-1 text-center">
      <label htmlFor={inputId}>
        <Typography size="caption" color="text-secondary">
          {t('view.due')}
        </Typography>
      </label>
      <TaskDueDate task={task} className="text-caption" />
      <div className="flex items-center gap-2">
        <Input
          id={inputId}
          type="datetime-local"
          className="w-52"
          value={value}
          disabled={disabled}
          onChange={(event) => {
            setDraft({ base: stored, value: event.target.value });
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit();
          }}
        />
        {task.dueAt !== null ? (
          <Button
            type="button"
            variant="secondary"
            size="s"
            disabled={disabled}
            onClick={() => {
              setDraft(null);
              onChange(null);
            }}
          >
            {t('due.clear')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
