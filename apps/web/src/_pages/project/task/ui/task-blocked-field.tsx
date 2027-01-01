'use client';

import { type MouseEvent, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Ban, Pencil } from 'lucide-react';
import {
  TASK_BLOCKED_REASON_MAX_LENGTH,
  TaskBlockedReasonSchema,
  type TaskResponse,
} from '@app/contracts';
import {
  type TaskFieldBase,
  taskBlockedReasonField,
  TaskFieldSaveStatus,
  useTaskFieldMutation,
} from '@/entities/task';
import { cn } from '@/shared/lib';
import { Button, Field, Modal, Textarea, useIsConcealed, WaitingNote } from '@/shared/ui';
import { wrappingButtonClass } from './wrapping-button';

interface TaskBlockedFieldProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
}

interface Draft {
  text: string;
  base: TaskFieldBase<string | null>;
  /** The text is the person's: typed here, or kept from a save that failed. */
  isTyped?: boolean;
}

/**
 * «Blocked, and why» of the task card (UL-304), saved through the shared field mutation (UL-277).
 * Whoever can open the card can change it: reading and writing tasks are one permission.
 * The dialog closes as the save starts, so it never waits for the network. The reason is plain
 * text. The block has one height whether the task is blocked or not: somebody else's change must
 * not move what is below it (UL-836), so a long reason scrolls inside.
 *
 * Over a concealed card (UL-1123) the dialog waits, and shows the reason only if it was changed here.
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
  const isWaiting = useIsConcealed();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [touched, setTouched] = useState(false);
  // Kept while the window fades out: its title must not change on the way.
  const [editing, setEditing] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // Where the focus goes once the dialog is gone: Radix returns it only to its own trigger.
  const focusRef = useRef<HTMLElement | null>(null);

  const returnFocus = (event: Event) => {
    event.preventDefault();
    const target = focusRef.current;
    (target?.isConnected ? target : rootRef.current)?.focus();
  };

  // An api rolled back to before UL-304 does not send the field: the reason is unknown, not
  // empty, and a dialog opened on it could later replace one its author never saw.
  const { blockedReason } = task as Partial<TaskResponse>;

  const open = (event: MouseEvent<HTMLButtonElement>) => {
    focusRef.current = event.currentTarget;
    // A failed save keeps its text: the dialog opens on it.
    const kept = state.status === 'conflict' || state.status === 'error' ? state.value : null;
    setTouched(false);
    setEditing(Boolean(blockedReason));
    setDraft({
      text: kept ?? blockedReason ?? '',
      base: mutation.baseOf(task),
      isTyped: kept !== null,
    });
  };

  const close = () => {
    setDraft(null);
  };

  const value = draft?.text.trim() ?? '';
  // The contract's own rules; a pasted NUL never gets into the draft.
  const issue = TaskBlockedReasonSchema.safeParse(value).error?.issues[0];
  const validation =
    issue === undefined
      ? undefined
      : issue.code === 'too_big'
        ? t('reasonTooLong', { max: TASK_BLOCKED_REASON_MAX_LENGTH })
        : t('reasonRequired');

  const submit = () => {
    if (draft === null || isWaiting) return;
    setTouched(true);
    if (validation !== undefined) return;
    // The button that opened the dialog may go away with the new state: keep the focus on the
    // block itself, never on a button that does something.
    focusRef.current = rootRef.current;
    close();
    // With an earlier save of ours unanswered the server may hold another reason than the card:
    // then the same text as on the card is a change to send.
    if (value === draft.base.value && !draft.base.unconfirmed?.length) mutation.dismiss();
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
      role="group"
      aria-label={t('group')}
      className="@container flex flex-col items-start gap-2 rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      {/* The same height blocked or not; taller on a phone, where the actions have their own row. */}
      {/* Taller again where large text stacks the actions (UL-1104), blocked or not alike. */}
      <div className="flex h-28 w-full items-center sm:h-20 @max-[12rem]:h-44">
        {blockedReason === undefined ? null : !blockedReason ? (
          <Button
            type="button"
            variant="secondary"
            size="s"
            disabled={saving}
            className={wrappingButtonClass}
            onClick={open}
          >
            <Ban aria-hidden />
            {t('action')}
          </Button>
        ) : (
          <div className="flex size-full flex-col gap-1 rounded-xl border border-warning bg-warning-subtle p-2 sm:flex-row sm:gap-2">
            <div className="flex min-h-0 min-w-0 flex-1 rounded-md has-focus-visible:ring-3 has-focus-visible:ring-brand-ring">
              {/* Focusable, so a keyboard can scroll a long reason. The fade says there is more;
                  the padding lets the last line scroll out of it. */}
              <div
                role="region"
                aria-label={t('title')}
                tabIndex={0}
                className="w-full overflow-y-auto mask-b-from-[calc(100%-1rem)] pb-4 text-body-s leading-5 outline-none"
              >
                <p className="flex items-center gap-1 font-bold wrap-anywhere text-warning-hover dark:text-warning">
                  <Ban aria-hidden className="size-3.5 shrink-0" />
                  {t('title')}
                </p>
                <p className="whitespace-pre-wrap wrap-anywhere text-fg-secondary">
                  {blockedReason}
                </p>
              </div>
            </div>
            <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 self-end sm:self-center">
              <Button
                type="button"
                variant="secondary"
                size="icon"
                aria-label={t('edit')}
                title={t('edit')}
                disabled={saving}
                onClick={open}
              >
                <Pencil aria-hidden />
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="s"
                disabled={saving}
                className={wrappingButtonClass}
                onClick={unblock}
              >
                {t('unblock')}
              </Button>
            </div>
          </div>
        )}
      </div>
      <TaskFieldSaveStatus
        fieldName={t('fieldName')}
        state={state}
        format={(reason) => reason ?? ''}
        onRetry={() => {
          mutation.retry(task);
        }}
        onDismiss={mutation.dismiss}
      />
      <Modal
        isShown={draft !== null}
        onClose={close}
        onCloseAutoFocus={returnFocus}
        title={editing ? t('edit') : t('action')}
        size="m"
      >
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
              hint={t('counter', {
                count: Array.from(value).length,
                max: TASK_BLOCKED_REASON_MAX_LENGTH,
              })}
              error={touched ? validation : undefined}
              required
            >
              <Textarea
                autoFocus
                rows={4}
                className={cn(isWaiting && !draft.isTyped && 'invisible')}
                placeholder={t('reasonPlaceholder')}
                value={draft.text}
                onChange={(event) => {
                  // A pasted NUL is refused by the api and means nothing in a text.
                  setDraft({
                    ...draft,
                    text: event.target.value.replaceAll('\u0000', ''),
                    isTyped: true,
                  });
                }}
              />
            </Field>
            <WaitingNote isShown={isWaiting}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
            <div className="flex justify-end gap-3 pt-1">
              <Button type="button" variant="secondary" onClick={close}>
                {tCommon('actions.cancel')}
              </Button>
              <Button type="submit" disabled={isWaiting}>
                {editing ? tCommon('actions.save') : t('submit')}
              </Button>
            </div>
          </form>
        ) : null}
      </Modal>
    </div>
  );
}
