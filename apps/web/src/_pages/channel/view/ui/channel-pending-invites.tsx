import { useFormatter, useTranslations } from 'next-intl';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  getChannelListInvitesQueryKey,
  hasApiStatus,
  useApiErrorText,
  useChannelListInvites,
  useChannelRevokeInvite,
} from '@/shared/api';
import { Alert, Button, Skeleton, Typography } from '@/shared/ui';

export function ChannelPendingInvites({
  workspaceSlug,
  channelId,
  onRevoked,
}: {
  workspaceSlug: string;
  channelId: string;
  onRevoked: (inviteId: string) => void;
}) {
  const t = useTranslations('channel');
  const tCommon = useTranslations('common');
  const format = useFormatter();
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const invites = useChannelListInvites(workspaceSlug, channelId, {
    query: { refetchOnMount: 'always' },
  });
  const confirming = invites.data?.some(({ id }) => id === confirmId) ?? false;
  const inviteKey = getChannelListInvitesQueryKey(workspaceSlug, channelId);
  const removeFromList = async (inviteId: string) => {
    await queryClient.cancelQueries({ queryKey: inviteKey });
    queryClient.setQueryData<typeof invites.data>(inviteKey, (list) =>
      list?.filter(({ id }) => id !== inviteId),
    );
    onRevoked(inviteId);
    setConfirmId(null);
    await queryClient.invalidateQueries({ queryKey: inviteKey });
  };
  const revoke = useChannelRevokeInvite({
    mutation: {
      onSuccess: (_, { inviteId }) => removeFromList(inviteId),
      onError: (error, { inviteId }) =>
        hasApiStatus(error, 404) ? removeFromList(inviteId) : undefined,
    },
  });

  return (
    <section aria-label={t('pendingInvites.title')} className="flex flex-col gap-2 pb-3">
      <Typography as="h3" size="body-s" weight="700">
        {t('pendingInvites.title')}
      </Typography>
      {/* 404: the invitation is already gone (accepted, revoked or expired elsewhere), which is
          what the admin asked for, so the row just leaves the list. */}
      {revoke.isError && !hasApiStatus(revoke.error, 404) ? (
        <Alert
          palette="danger"
          title={t('pendingInvites.revokeFailed')}
          description={errorText(revoke.error)}
        />
      ) : null}
      {invites.isPending ? (
        <div role="status" aria-label={t('pendingInvites.loading')}>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : invites.isError ? (
        <div className="flex flex-col items-start gap-2">
          <Alert palette="danger" title={t('pendingInvites.loadFailed')} />
          <Button type="button" variant="secondary" onClick={() => void invites.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : invites.data.length === 0 ? (
        <Typography size="caption" color="text-secondary">
          {t('pendingInvites.empty')}
        </Typography>
      ) : (
        <ul className="divide-y divide-line">
          {invites.data.map(({ id, recipientName, expiresAt }) => (
            <li key={id} className="flex flex-col gap-2 py-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Typography className="min-w-0 flex-1 wrap-anywhere">{recipientName}</Typography>
                <Typography size="caption" color="text-secondary">
                  <time dateTime={expiresAt}>
                    {t('pendingInvites.expiresAt', {
                      date: format.dateTime(new Date(expiresAt), 'dateTime'),
                    })}
                  </time>
                </Typography>
                {confirmId !== id ? (
                  <Button
                    type="button"
                    variant="secondary"
                    palette="danger"
                    aria-label={t('pendingInvites.revokeFor', { name: recipientName })}
                    disabled={confirming || revoke.isPending}
                    onClick={() => {
                      revoke.reset();
                      setConfirmId(id);
                    }}
                  >
                    {t('pendingInvites.revoke')}
                  </Button>
                ) : null}
              </div>
              {confirmId === id ? (
                <div className="flex flex-col items-start gap-2 rounded-xl border border-line p-3">
                  <Typography as="p" className="wrap-anywhere">
                    {t('pendingInvites.confirmRevoke', { name: recipientName })}
                  </Typography>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={revoke.isPending}
                      onClick={() => {
                        revoke.reset();
                        setConfirmId(null);
                      }}
                    >
                      {tCommon('actions.cancel')}
                    </Button>
                    <Button
                      type="button"
                      palette="danger"
                      loading={revoke.isPending}
                      onClick={() => {
                        if (!revoke.isPending) {
                          revoke.mutate({ slug: workspaceSlug, channelId, inviteId: id });
                        }
                      }}
                    >
                      {t('pendingInvites.revoke')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
