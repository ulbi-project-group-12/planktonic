'use client';

import { type MouseEvent, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Ban } from 'lucide-react';
import { TASK_BLOCKED_REASON_MAX_LENGTH, type TaskResponse } from '@app/contracts';
import {
  type TaskFieldBase,
  taskBlockedReasonField,
  TaskFieldSaveStatus,
  useTaskFieldMutation,
} from '@/entities/task';
import { Alert, Button, Field, Modal, Textarea } from '@/shared/ui';

interface TaskBlockedFieldProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

interface Draft {
  text: string;
  base: TaskFieldBase<string | null>;
}

/**
 * «Blocked, and why» of the task card (UL-304), saved through the shared field mutation (UL-277).
 * Whoever can open the card can change it: reading and writing tasks are one permission.
 * The dialog closes as the save starts, so it never waits for the network. The reason is plain
 * text.
 */
export function TaskBlockedField({ task, workspaceSlug, projectKey }: TaskBlockedFieldProps) {
  const t = useTranslations('task.blocked');
  const tCommon = useTranslations('common');
  const mutation = useTaskFieldMutation({
    workspaceSlug,
    projectKey,
    taskKey: task.key,
    field: taskBlockedReasonField,
  });
  const { state } = mutation;
  const saving = state.status === 'saving';
  const [draft, setDraft] = useState<Draft | null>(null);
  const [touched, setTouched] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // Where the focus goes once the dialog is gone: Radix returns it only to its own trigger.
  const focusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (draft !== null) return;
    const target = focusRef.current;
    focusRef.current = null;
    (target?.isConnected === false ? rootRef.current : target)?.focus();
  }, [draft]);

  const open = (event: MouseEvent<HTMLButtonElement>) => {
    focusRef.current = event.currentTarget;
    // A failed save keeps its text: the dialog opens on it.
    const kept = state.status === 'conflict' || state.status === 'error' ? state.value : null;
    setTouched(false);
    setDraft({ text: kept ?? task.blockedReason ?? '', base: mutation.baseOf(task) });
  };

  const close = () => {
    setDraft(null);
  };

  const value = draft?.text.trim() ?? '';
  const validation =
    value === ''
      ? t('reasonRequired')
      : value.length > TASK_BLOCKED_REASON_MAX_LENGTH
        ? t('reasonTooLong', { max: TASK_BLOCKED_REASON_MAX_LENGTH })
        : undefined;

  const submit = () => {
    if (draft === null) return;
    setTouched(true);
    if (validation !== undefined) return;
    // The button that opened the dialog may go away with the new state: keep the focus on the
    // block itself, never on a button that does something.
    focusRef.current = rootRef.current;
    close();
    if (value === draft.base.value) mutation.dismiss();
    else mutation.save(value, draft.base);
  };

  const unblock = () => {
    rootRef.current?.focus();
    mutation.save(null, mutation.baseOf(task));
  };

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="flex flex-col items-start gap-2 rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      {!task.blockedReason ? (
        <Button type="button" variant="secondary" size="s" disabled={saving} onClick={open}>
          <Ban aria-hidden />
          {t('action')}
        </Button>
      ) : (
        <>
          <Alert
            palette="warning"
            role={null}
            title={t('title')}
            description={task.blockedReason}
            className="w-full whitespace-pre-wrap wrap-anywhere"
          />
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" size="s" disabled={saving} onClick={open}>
              {t('edit')}
            </Button>
            <Button type="button" variant="secondary" size="s" disabled={saving} onClick={unblock}>
              {t('unblock')}
            </Button>
          </div>
        </>
      )}
      <TaskFieldSaveStatus
        fieldName={t('fieldName')}
        state={state}
        format={(reason) => reason ?? ''}
        onRetry={() => {
          mutation.retry(task);
        }}
        onDismiss={mutation.dismiss}
      />
      <Modal isShown={draft !== null} onClose={close} title={t('action')} size="m">
        {draft !== null ? (
          <form
            noValidate
            className="flex flex-col gap-5"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Field
              label={t('reasonLabel')}
              hint={t('counter', { count: value.length, max: TASK_BLOCKED_REASON_MAX_LENGTH })}
              error={touched ? validation : undefined}
              required
            >
              <Textarea
                autoFocus
                rows={4}
                placeholder={t('reasonPlaceholder')}
                value={draft.text}
                onChange={(event) => {
                  // A pasted NUL is refused by the api and means nothing in a text.
                  setDraft({ ...draft, text: event.target.value.replaceAll('\u0000', '') });
                }}
              />
            </Field>
            <div className="flex justify-end gap-3 pt-1">
              <Button type="button" variant="secondary" onClick={close}>
                {tCommon('actions.cancel')}
              </Button>
              <Button type="submit">{t('submit')}</Button>
            </div>
          </form>
        ) : null}
      </Modal>
    </div>
  );
}
