'use client';

import { useTranslations } from 'next-intl';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import type { ChannelInviteParams } from '@app/contracts';
import { getChannelGetByIdQueryKey, hasApiStatus, useChannelAcceptInvite } from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Button, Typography } from '@/shared/ui';

export function ChannelInviteAcceptance({ slug, channelId, inviteId }: ChannelInviteParams) {
  const t = useTranslations('channel');
  const router = useRouter();
  const queryClient = useQueryClient();
  const accept = useChannelAcceptInvite();
  const expired = hasApiStatus(accept.error, 410);
  const unavailable = hasApiStatus(accept.error, 404);

  return (
    <>
      <Typography as="h1" size="h3">
        {t('inviteTitle')}
      </Typography>
      {accept.isError ? (
        <Alert
          palette="danger"
          title={
            expired ? t('inviteExpired') : unavailable ? t('inviteUnavailable') : t('acceptFailed')
          }
        />
      ) : null}
      <Button
        type="button"
        className="w-fit"
        loading={accept.isPending}
        disabled={accept.isPending || accept.isSuccess || expired || unavailable}
        onClick={() => {
          accept.mutate(
            { slug, channelId, inviteId },
            {
              onSuccess: (channel) => {
                void queryClient.invalidateQueries({
                  queryKey: getChannelGetByIdQueryKey(slug, channel.id),
                });
                void queryClient.invalidateQueries({
                  predicate: ({ queryKey: [path] }) =>
                    typeof path === 'string' &&
                    path.startsWith(`/api/workspaces/${slug}/projects/`) &&
                    path.endsWith('/channels'),
                });
                router.replace(routes.channel(slug, channel.id));
              },
            },
          );
        }}
      >
        {t('acceptInvite')}
      </Button>
    </>
  );
}
