'use client';

import { type KeyboardEvent, type ReactNode, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pencil } from 'lucide-react';
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
  type TaskResponse,
} from '@app/contracts';
import {
  type TaskFieldBase,
  type TaskFieldConfig,
  TaskFieldSaveStatus,
  taskDescriptionField,
  taskTitleField,
  useTaskFieldMutation,
} from '@/entities/task';
import { cn } from '@/shared/lib';
import { Button, Input, Textarea, useIsConcealed, WaitingNote } from '@/shared/ui';

type TextFieldKey = 'title' | 'description';

// Both fields are plain strings, so one config type covers them; the hook stays generic for
// fields whose values differ (assignee, due date, checklist).
const FIELDS: Record<TextFieldKey, { config: TaskFieldConfig<TextFieldKey>; max: number }> = {
  title: { config: taskTitleField as TaskFieldConfig<TextFieldKey>, max: TASK_TITLE_MAX_LENGTH },
  description: {
    config: taskDescriptionField as TaskFieldConfig<TextFieldKey>,
    max: TASK_DESCRIPTION_MAX_LENGTH,
  },
};

interface TaskTextFieldProps {
  field: TextFieldKey;
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
  /** The read-only rendering of the current value (the heading, the paragraph). */
  children: ReactNode;
}

interface Draft {
  text: string;
  base: TaskFieldBase<string>;
  /**
   * The text is the person's: typed here, or kept from a save that failed. Also once it is back to
   * what it was: it must not go from under the cursor.
   */
  isTyped?: boolean;
}

/**
 * Inline edit of the task title or description (UL-277). The view shows the cached task — the
 * optimistic value while saving, the server state after a failure — and the save status under it
 * keeps the user's text with Retry. Edit opens the editor on the current value, or on
 * the kept text after a failure, and the base for the optimistic version is taken at that moment.
 *
 * On a concealed card (UL-1123) the editor stays in view once something is typed there, and waits.
 */
export function TaskTextField({
  field,
  task,
  workspaceSlug,
  projectKey,
  children,
}: TaskTextFieldProps) {
  const t = useTranslations('task');
  const tCommon = useTranslations('common');
  const { config, max } = FIELDS[field];
  const mutation = useTaskFieldMutation({
    workspaceSlug,
    projectKey,
    taskKey: task.key,
    field: config,
  });
  const { state } = mutation;
  const isWaiting = useIsConcealed();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [touched, setTouched] = useState(false);

  const current = config.read(task);
  const multiline = field === 'description';
  const label = t(field === 'title' ? 'edit.titleLabel' : 'edit.descriptionLabel');

  const open = () => {
    // The failure stays until the user submits: cancelling the editor brings the banner and the
    // kept text back instead of losing them.
    const kept = state.status === 'conflict' || state.status === 'error' ? state.value : undefined;
    setTouched(false);
    setDraft({
      text: kept ?? current,
      base: mutation.baseOf(task),
      isTyped: kept !== undefined,
    });
  };

  const close = () => {
    setDraft(null);
  };

  if (draft === null) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">{children}</div>
          <Button
            type="button"
            variant="subtle"
            size="icon"
            aria-label={t(field === 'title' ? 'edit.editTitle' : 'edit.editDescription')}
            title={t('edit.action')}
            disabled={state.status === 'saving'}
            onClick={open}
          >
            <Pencil />
          </Button>
        </div>
        <TaskFieldSaveStatus
          fieldName={t(`edit.fieldNames.${field}`)}
          state={state}
          onRetry={() => {
            mutation.retry(task);
          }}
          onDismiss={mutation.dismiss}
        />
      </div>
    );
  }

  const value = draft.text.trim();
  const validation =
    field === 'title' && value === ''
      ? t('form.validation.titleRequired')
      : value.length > max
        ? t(
            field === 'title'
              ? 'form.validation.titleTooLong'
              : 'form.validation.descriptionTooLong',
            { max },
          )
        : undefined;
  const message = touched ? validation : undefined;

  const submit = () => {
    if (isWaiting) return;
    setTouched(true);
    if (validation !== undefined) return;
    setDraft(null);
    // The user kept the value they started from: no request, no event, and the failure the edit
    // answered is settled.
    if (value === draft.base.value) {
      mutation.dismiss();
      return;
    }
    mutation.save(value, draft.base);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Keys that confirm or cancel an IME composition are not ours. Safari ends the composition
    // before the Enter keydown, so only keyCode 229 tells that Enter apart there.
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only signal Safari gives here
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    const submitKey = multiline
      ? event.key === 'Enter' && (event.ctrlKey || event.metaKey)
      : event.key === 'Enter';
    if (submitKey) {
      event.preventDefault();
      submit();
    }
  };

  const common = {
    value: draft.text,
    'aria-label': label,
    autoFocus: true,
    status: message ? ('error' as const) : ('default' as const),
    message,
    hint: t(multiline ? 'edit.saveDescriptionHint' : 'edit.saveHint'),
    onKeyDown,
  };

  return (
    <form
      className={cn('flex flex-col gap-2', draft.isTyped && 'visible')}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {multiline ? (
        <Textarea
          {...common}
          rows={6}
          onChange={(event) => {
            setDraft({ ...draft, text: event.target.value, isTyped: true });
          }}
        />
      ) : (
        <Input
          {...common}
          onChange={(event) => {
            setDraft({ ...draft, text: event.target.value, isTyped: true });
          }}
        />
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="s" disabled={isWaiting}>
          {tCommon('actions.save')}
        </Button>
        <Button type="button" size="s" variant="secondary" onClick={close}>
          {tCommon('actions.cancel')}
        </Button>
      </div>
      <WaitingNote isShown={isWaiting}>{tCommon('actions.saveWaitsForPage')}</WaitingNote>
    </form>
  );
}
