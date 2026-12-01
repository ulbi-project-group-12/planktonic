'use client';

import { useTranslations } from 'next-intl';
import { useAuthMe } from '@/shared/api';
import { Alert, Skeleton, Typography } from '@/shared/ui';
import { ProfileForm } from './profile-form';

export function ProfileSettingsPage() {
  const t = useTranslations('account.profile');
  const tCommon = useTranslations('common');
  const profile = useAuthMe();

  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-2xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>

      {profile.isPending ? (
        <div className="flex flex-col gap-3" aria-label={t('loading')}>
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : profile.data ? (
        // A background refetch error must not unmount the form and drop unsaved edits.
        <>
          {profile.error ? (
            <Alert
              palette="warning"
              title={t('refreshFailed')}
              description={t('refreshFailedHint')}
              action={{
                label: tCommon('actions.retry'),
                onClick: () => {
                  void profile.refetch();
                },
              }}
            />
          ) : null}
          <ProfileForm initial={profile.data} />
        </>
      ) : (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void profile.refetch();
            },
          }}
        />
      )}
    </main>
  );
}
