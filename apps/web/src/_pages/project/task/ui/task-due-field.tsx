'use client';

import { type FocusEvent, type KeyboardEvent, useId, useState } from 'react';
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
  const [invalid, setInvalid] = useState(false);
  const value = draft !== null && draft.base === stored ? draft.value : stored;
  const errorId = `${inputId}-error`;

  const commit = (input: HTMLInputElement) => {
    // A half-typed date reads as '' with `badInput`: that is not a cleared field, so the
    // deadline stays and the reader is told, instead of the deadline being removed.
    if (input.validity.badInput) {
      setInvalid(true);
      return;
    }
    if (value === stored) {
      setDraft(null);
      setInvalid(false);
      return;
    }
    // An emptied field removes the deadline, like Remove.
    if (value === '') {
      setDraft(null);
      setInvalid(false);
      if (task.dueAt !== null) onChange(null);
      return;
    }
    const dueAt = localInputToDueAt(value);
    // A time the zone skips (summer time) or an incomplete value keeps the draft for a fix.
    if (dueAt === undefined) {
      setInvalid(true);
      return;
    }
    setDraft(null);
    setInvalid(false);
    if (dueAt !== task.dueAt) onChange(dueAt);
  };

  const onBlur = (event: FocusEvent<HTMLInputElement>) => {
    // Focus moving to Remove: the click clears the deadline, so saving the draft first would
    // send a change that the removal then cannot follow while it is in flight.
    if (
      event.relatedTarget instanceof HTMLElement &&
      event.relatedTarget.dataset.dueClear !== undefined
    ) {
      return;
    }
    commit(event.currentTarget);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commit(event.currentTarget);
  };

  return (
    <div className="flex max-w-full flex-col items-center gap-1 text-center">
      <label htmlFor={inputId}>
        <Typography size="caption" color="text-secondary">
          {t('view.due')}
        </Typography>
      </label>
      <TaskDueDate task={task} className="flex-wrap justify-center text-caption" />
      <div className="flex max-w-full flex-wrap items-center justify-center gap-2">
        <div className="w-52 max-w-full">
          <Input
            id={inputId}
            type="datetime-local"
            value={value}
            disabled={disabled}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            onChange={(event) => {
              setDraft({ base: stored, value: event.target.value });
            }}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          />
        </div>
        {task.dueAt !== null ? (
          <Button
            type="button"
            variant="secondary"
            size="s"
            disabled={disabled}
            data-due-clear=""
            onClick={() => {
              setDraft(null);
              setInvalid(false);
              onChange(null);
            }}
          >
            {t('due.clear')}
          </Button>
        ) : null}
      </div>
      {invalid ? (
        <Typography id={errorId} size="caption" color="danger" role="alert">
          {t('due.invalid')}
        </Typography>
      ) : null}
    </div>
  );
}
