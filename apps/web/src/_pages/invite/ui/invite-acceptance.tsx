'use client';

import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect } from 'react';
import { isApiError, useApiErrorText } from '@/shared/api';
import { clearPendingInvite, routes } from '@/shared/config';
import { Alert, Button, Link, Skeleton, Spinner, Typography } from '@/shared/ui';
import { useAcceptInvite, useInvite } from '../api/invite';

interface InviteAcceptanceProps {
  token: string;
}

/** The title of a dead link: the api's code (`invite.expired`, ...) in the interface language. */
function unavailableInviteTitle(
  error: unknown,
  errorText: ReturnType<typeof useApiErrorText>,
): string | undefined {
  if (!isApiError(error)) return;
  if (error.status === 404) return errorText(error, 'invite.not_found');
  if (error.status === 410) return errorText(error, 'resource.gone');
}

function isDeadInvite(error: unknown): boolean {
  return isApiError(error) && (error.status === 404 || error.status === 410);
}

export function InviteAcceptance({ token }: InviteAcceptanceProps) {
  const t = useTranslations('invite');
  const tCommon = useTranslations('common');
  const router = useRouter();
  const invite = useInvite(token);
  const accept = useAcceptInvite(token);
  const errorText = useApiErrorText();
  // The kept token is done with once the invitation is used or dead; a network failure keeps it
  // for a retry. A dead link keeps no credential in storage, a used one cannot be replayed.
  const finished = accept.isSuccess || isDeadInvite(accept.error) || isDeadInvite(invite.error);

  useEffect(() => {
    if (finished) clearPendingInvite(token);
  }, [finished, token]);

  if (accept.data?.outcome === 'already_member') {
    return (
      <div className="flex flex-col gap-4">
        <Typography as="h1" size="h3">
          {t('alreadyMember')}
        </Typography>
        <Link href={routes.workspace(accept.data.workspaceSlug)}>{t('openWorkspace')}</Link>
      </div>
    );
  }

  // The accept consumed the token: the invite query refetches behind our back (its cache
  // entry was dropped) and now fails — but this screen is already leaving, so neither that
  // error nor a reload skeleton may flash before the navigation lands.
  if (accept.isSuccess) {
    return (
      <div className="flex items-center gap-2" role="status">
        <Spinner size="s" />
        <Typography color="text-secondary">{t('opening')}</Typography>
      </div>
    );
  }

  const unavailableTitle =
    unavailableInviteTitle(accept.error, errorText) ??
    unavailableInviteTitle(invite.error, errorText);
  if (unavailableTitle) {
    return <Alert palette="danger" title={unavailableTitle} description={t('askForNew')} />;
  }

  if (invite.isPending) {
    return (
      <div className="flex flex-col gap-4" role="status" aria-label={t('loading')}>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-6 w-64" />
        <Skeleton className="h-10 w-40" />
      </div>
    );
  }

  if (invite.isError) {
    return (
      <Alert
        palette="danger"
        title={t('loadFailed')}
        description={tCommon('errors.connection')}
        action={{
          label: t('tryAgain'),
          onClick: () => {
            void invite.refetch();
          },
        }}
      />
    );
  }

  const data = invite.data;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="h4">
          {data.workspaceName}
        </Typography>
        <Typography as="p" color="text-secondary">
          {t('yourRole', { role: t(`roles.${data.role}`) })}
        </Typography>
      </div>
      {accept.isError && (
        <Alert palette="danger" title={t('acceptFailed')} description={t('acceptFailedHint')} />
      )}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          disabled={accept.isPending}
          onClick={() => {
            accept.mutate(undefined, {
              onSuccess: (result) => {
                if (result.outcome === 'joined')
                  router.push(routes.workspace(result.workspaceSlug));
              },
            });
          }}
        >
          {accept.isPending ? t('joining') : t('join')}
        </Button>
        {accept.isPending && <Spinner size="s" />}
      </div>
    </div>
  );
}
