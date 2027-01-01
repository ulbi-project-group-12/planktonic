'use client';

import { useTranslations } from 'next-intl';
import { isApiError, RequestTimeoutError, useApiErrorText } from '@/shared/api';
import { Alert, Typography } from '@/shared/ui';
import type { TaskFieldMutationState } from '../api/use-task-field-mutation';

/** The user's value as the failure banner quotes it: long text is cut, not the whole field. */
const QUOTE_LENGTH = 120;

/**
 * In a narrow card (large text on a phone, UL-1104) the icon and the cross share a line and the
 * text takes the whole width under them; a long word breaks instead of widening the card.
 */
const ALERT_CLASS =
  'max-w-full wrap-anywhere @max-[19rem]:flex-wrap @max-[19rem]:gap-2 @max-[19rem]:p-2 @max-[19rem]:[&>div]:order-last @max-[19rem]:[&>div]:basis-full @max-[19rem]:[&>[data-slot=alert-close]]:ml-auto';

interface TaskFieldSaveStatusProps<V> {
  /** The field's name inside a sentence, lower case: `task.edit.fieldNames.<key>`. */
  fieldName: string;
  state: TaskFieldMutationState<V>;
  /** How the kept value is quoted in the banner; strings are quoted as they are. */
  format?: (value: V) => string;
  onRetry: () => void;
  onDismiss: () => void;
}

function quote(text: string): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > QUOTE_LENGTH ? `${chars.slice(0, QUOTE_LENGTH).join('')}…` : chars.join('');
}

/**
 * The save outcome next to one task card field (UL-277), shared by every editable field: a polite
 * "saving" line while the request is in flight; after a failure a banner that quotes the user's
 * value — kept by the mutation, while the field itself shows the actual state — with Retry
 * and a cross that forgets the value. A conflict is a warning (nothing is broken, someone was
 * faster); other failures are errors with the api's text, and no retry when it cannot help.
 */
export function TaskFieldSaveStatus<V>({
  fieldName,
  state,
  format = (value) => String(value),
  onRetry,
  onDismiss,
}: TaskFieldSaveStatusProps<V>) {
  const t = useTranslations('task.edit');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();

  if (state.status === 'idle') return null;
  if (state.status === 'saving') {
    return (
      <Typography size="caption" color="text-secondary" role="status">
        {t('saving')}
      </Typography>
    );
  }

  const text = format(state.value);
  const value = text.trim() === '' ? t('empty') : quote(text);
  const retry = { label: tCommon('actions.retry'), onClick: onRetry };

  if (state.status === 'conflict') {
    return (
      <Alert
        className={ALERT_CLASS}
        palette="warning"
        title={t('conflict')}
        description={t('conflictHint', { value })}
        action={retry}
        closable
        onClose={onDismiss}
      />
    );
  }

  // No answer at all is a network failure: the api's catalog has no code for it.
  const reason = isApiError(state.error)
    ? errorText(state.error, 'server.internal')
    : state.error instanceof RequestTimeoutError
      ? t('timeout')
      : tCommon('errors.network');
  return (
    <Alert
      className={ALERT_CLASS}
      palette="danger"
      title={t('failed', { field: fieldName })}
      description={`${reason} ${t('failedHint', { value })}`}
      action={state.retryable ? retry : undefined}
      closable
      onClose={onDismiss}
    />
  );
}
