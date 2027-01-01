'use client';

import { type SubmitEvent, useId, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { CHECKLIST_ITEM_TEXT_MAX_LENGTH, type TaskResponse } from '@app/contracts';
import { isApiError, useApiErrorText } from '@/shared/api';
import { cn } from '@/shared/lib';
import { Alert, Button, Checkbox, Input, Progress, Typography, useIsConcealed } from '@/shared/ui';
import {
  type ChecklistAction,
  type ChecklistFailure,
  isPendingItem,
  useTaskChecklist,
} from '../model/use-task-checklist';

interface TaskChecklistProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

function failureKind({ action, mayBeStored }: ChecklistFailure) {
  if (mayBeStored) return 'addUnclear';
  if (action.kind === 'mark') return action.done ? 'mark' : 'unmark';
  return action.kind;
}

function failureText(action: ChecklistAction): string {
  return action.kind === 'add' ? action.text : action.item.text;
}

/**
 * The checklist block of the task card (UL-281): items in the order they were added, a
 * «done / total» counter, a field that appends an item, a mark and a delete per item. Changes
 * show at once; a failure is rolled back and leaves a banner with «Retry», like the field edits.
 * On a concealed card (UL-1123) the text of a new item stays in view and waits.
 */
export function TaskChecklist({ task, workspaceSlug, projectKey }: TaskChecklistProps) {
  const t = useTranslations('task.checklist');
  const titleId = useId();
  const items = task.checklist ?? [];
  const done = items.filter((item) => item.done).length;
  const checklist = useTaskChecklist({ workspaceSlug, projectKey, taskKey: task.key });
  const isWaiting = useIsConcealed();
  const [draft, setDraft] = useState('');
  /** Also when it is cleared: the field must not go from under the cursor. */
  const [isTyped, setIsTyped] = useState(false);
  const text = draft.trim();
  // Counted in UTF-16 units, exactly like the api's zod `.max()`, so the form never lets through
  // text the api refuses.
  const tooLong = text.length > CHECKLIST_ITEM_TEXT_MAX_LENGTH;

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (text === '' || tooLong || isWaiting) return;
    checklist.add(text);
    setDraft('');
    setIsTyped(false);
  };

  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-4">
        <Typography as="h2" size="h5" id={titleId}>
          {t('title')}
        </Typography>
        {items.length > 0 ? (
          <Typography size="caption" color="text-secondary" aria-hidden>
            {done} / {items.length}
          </Typography>
        ) : null}
      </div>
      {items.length > 0 ? (
        <Progress
          value={(done / items.length) * 100}
          aria-label={t('progress', { done, total: items.length })}
          getValueLabel={() => t('progress', { done, total: items.length })}
        />
      ) : null}

      {items.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {items.map((item) => {
            const pending = isPendingItem(item);
            return (
              <li key={item.id} className="group flex items-center justify-between gap-2">
                <Checkbox
                  checked={item.done}
                  disabled={pending}
                  label={item.text}
                  onCheckedChange={(checked) => {
                    checklist.mark(item, checked);
                  }}
                  className="min-w-0 [&_label]:wrap-anywhere"
                />
                <Button
                  type="button"
                  variant="subtle"
                  size="icon"
                  disabled={pending}
                  aria-label={t('delete', { text: item.text })}
                  onClick={() => {
                    checklist.remove(item);
                  }}
                >
                  <X />
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <Typography as="p" color="text-secondary">
          {t('empty')}
        </Typography>
      )}

      <form
        onSubmit={submit}
        className={cn('flex flex-wrap items-start gap-2', isTyped && 'visible')}
      >
        {/* Too narrow for both (large text, UL-1104): the button goes under the field. */}
        <div className="min-w-[min(8rem,100%)] flex-1">
          <Input
            aria-label={t('newItem')}
            placeholder={t('newItemPlaceholder')}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setIsTyped(true);
            }}
            status={tooLong ? 'error' : 'default'}
            message={tooLong ? t('tooLong', { max: CHECKLIST_ITEM_TEXT_MAX_LENGTH }) : undefined}
          />
        </div>
        <Button type="submit" variant="secondary" disabled={text === '' || tooLong || isWaiting}>
          {t('add')}
        </Button>
      </form>

      {checklist.failure ? (
        <ChecklistFailureAlert
          failure={checklist.failure}
          onRetry={checklist.retry}
          onDismiss={checklist.dismiss}
        />
      ) : null}
    </section>
  );
}

function ChecklistFailureAlert({
  failure,
  onRetry,
  onDismiss,
}: {
  failure: ChecklistFailure;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations('task.checklist');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  // No answer at all is a network failure: the api's catalog has no code for it.
  const reason = isApiError(failure.error)
    ? errorText(failure.error, 'server.internal')
    : tCommon('errors.network');
  return (
    <Alert
      palette="danger"
      title={t(`failed.${failureKind(failure)}`, { text: failureText(failure.action) })}
      description={
        failure.mayBeStored && failure.retryable ? `${reason} ${t('failed.addSafe')}` : reason
      }
      action={failure.retryable ? { label: tCommon('actions.retry'), onClick: onRetry } : undefined}
      closable
      onClose={onDismiss}
    />
  );
}
