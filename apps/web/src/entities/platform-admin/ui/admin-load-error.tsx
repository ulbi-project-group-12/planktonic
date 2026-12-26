'use client';

import { useTranslations } from 'next-intl';
import { hasApiStatus, isApiError, useApiErrorText } from '@/shared/api';
import { Alert } from '@/shared/ui';

/**
 * A failed admin read: the api's text, or the network one. A 403 (2FA was reset) gets no Retry:
 * asking again cannot change the answer.
 */
export function AdminLoadError({
  error,
  onRetry,
}: Readonly<{ error: unknown; onRetry: () => void }>) {
  const t = useTranslations('admin.common');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  return (
    <Alert
      palette="danger"
      title={t('loadFailed')}
      description={isApiError(error) ? apiErrorText(error) : tCommon('errors.network')}
      action={
        hasApiStatus(error, 403) ? undefined : { label: tCommon('actions.retry'), onClick: onRetry }
      }
    />
  );
}
