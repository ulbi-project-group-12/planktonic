'use client';

import { type FocusEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { TaskDueDate } from '@/entities/task';
import { getSessionStamp } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Button, Input, Typography, useIsConcealed } from '@/shared/ui';
import { dueAtToLocalInput, localInputToDueAt } from '../model/due-input';

/** A date about as long as a date gets in either language: September, two digits everywhere. */
const LONGEST_DATE = new Date('2000-09-28T22:58:00.000Z');

interface TaskDueFieldProps {
  task: Pick<TaskResponse, 'id' | 'dueAt' | 'status'>;
  disabled?: boolean;
  onChange: (dueAt: string | null) => void;
}

/**
 * Deadline of the task card (UL-279): the formatted deadline (overdue marked), a local
 * date-and-time picker that saves when it loses focus or on Enter, and «Remove» to clear it. On a
 * concealed card (UL-1123) a date typed there stays in view, and is saved once the card is back.
 */
export function TaskDueField({ task, disabled, onChange }: TaskDueFieldProps) {
  const t = useTranslations('task');
  const format = useFormatter();
  const inputId = useId();
  const stored = dueAtToLocalInput(task.dueAt);
  // The draft follows the stored value until the reader starts typing; a server answer that
  // changes the deadline (a 409, another tab) resets it.
  const [draft, setDraft] = useState<{ base: string; value: string } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const isWaiting = useIsConcealed();
  const inputRef = useRef<HTMLInputElement>(null);
  /** The session and task in which the field was left, or Enter pressed, on a concealed card. */
  const owedRef = useRef<{ session: string; taskId: string } | null>(null);
  const value = draft !== null && draft.base === stored ? draft.value : stored;
  const errorId = `${inputId}-error`;

  const commit = (input: HTMLInputElement) => {
    if (isWaiting) {
      owedRef.current = { session: getSessionStamp(), taskId: task.id };
      return;
    }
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

  useEffect(() => {
    const owed = owedRef.current;
    if (isWaiting || owed === null) return;
    owedRef.current = null;
    const isSame = owed.session === getSessionStamp() && owed.taskId === task.id;
    if (inputRef.current && isSame) commit(inputRef.current);
  });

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
      {/* In a narrow card (UL-1104) the line keeps the height of its longest state, an overdue
          date, so a saved deadline does not move what is below (UL-836). The words of that
          unseen twin are drawn by CSS: it is not text of the page. */}
      <div className="grid justify-items-center">
        <TaskDueDate
          task={task}
          className="flex-wrap justify-center text-caption [grid-area:1/1]"
        />
        <span
          aria-hidden
          className="invisible hidden flex-wrap content-start items-center justify-center gap-1 text-caption font-semibold [grid-area:1/1] @max-[19rem]:inline-flex"
        >
          <span className="size-3.5 shrink-0" />
          {/* In UTC, or the reader's zone could turn it into a shorter one; the padding is for
              the month names that are wider than this one. */}
          <span
            data-text={format.dateTime(LONGEST_DATE, 'dateTime', { timeZone: 'UTC' })}
            className="px-1 before:content-[attr(data-text)]"
          />
          <span data-text={t('due.overdue')} className="before:content-[attr(data-text)]" />
        </span>
      </div>
      <div className="flex max-w-full items-center justify-center gap-2 @max-[19rem]:flex-col">
        <div className="w-52 max-w-full">
          <Input
            ref={inputRef}
            id={inputId}
            type="datetime-local"
            value={value}
            disabled={disabled}
            className={cn(draft !== null && 'visible')}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            onChange={(event) => {
              setDraft({ base: stored, value: event.target.value });
            }}
            onFocus={() => {
              owedRef.current = null;
            }}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
          />
        </div>
        {/* Where it stands under the field it keeps its place without a deadline too. */}
        <Button
          type="button"
          variant="secondary"
          size="s"
          disabled={disabled === true || task.dueAt === null}
          aria-hidden={task.dueAt === null || undefined}
          tabIndex={task.dueAt === null ? -1 : undefined}
          className={cn(task.dueAt === null && 'invisible hidden @max-[19rem]:inline-flex')}
          data-due-clear=""
          onClick={() => {
            setDraft(null);
            setInvalid(false);
            onChange(null);
          }}
        >
          {t('due.clear')}
        </Button>
      </div>
      {invalid ? (
        <Typography id={errorId} size="caption" color="danger" role="alert">
          {t('due.invalid')}
        </Typography>
      ) : null}
    </div>
  );
}
