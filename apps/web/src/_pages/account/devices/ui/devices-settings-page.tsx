'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Alert, Skeleton, Typography } from '@/shared/ui';
import { useAuthSessions } from '../api/sessions';
import { useNow } from '../model/use-now';
import { SessionsTable } from './sessions-table';

export function DevicesSettingsPage() {
  const t = useTranslations('account.devices');
  const tCommon = useTranslations('common');
  const sessions = useAuthSessions();
  const now = useNow();
  const [actionError, setActionError] = useState<string>();

  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>

      {sessions.isPending ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t('loading')}>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : sessions.error ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void sessions.refetch();
            },
          }}
        />
      ) : (
        <>
          {actionError ? (
            <Alert palette="danger" title={t('revokeFailed')} description={actionError} />
          ) : null}
          <SessionsTable sessions={sessions.data ?? []} now={now} onError={setActionError} />
        </>
      )}
    </main>
  );
}
