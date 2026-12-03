'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { Users } from 'lucide-react';
import { useChannelMembers, useRemoveChannelMember } from '@/entities/channel';
import { useApiErrorText } from '@/shared/api';
import { ChannelInviteForm } from './channel-invite-form';
import { ChannelPendingInvites } from './channel-pending-invites';
import { Alert, Button, Modal, Skeleton, Typography } from '@/shared/ui';

interface ChannelMembersProps {
  workspaceSlug: string;
  channelId: string;
}

export function ChannelMembers({ workspaceSlug, channelId }: ChannelMembersProps) {
  const t = useTranslations('channel');
  const tCommon = useTranslations('common');
  const [open, setOpen] = useState(false);
  const [revokedInviteIds, setRevokedInviteIds] = useState<string[]>([]);
  // The member whose removal waits for confirmation: removal is destructive (the member loses the
  // channel history), so it is confirmed like archiving.
  const [pendingRemoval, setPendingRemoval] = useState<{ userId: string; name: string } | null>(
    null,
  );
  const roster = useChannelMembers(workspaceSlug, channelId, open);
  const removeMember = useRemoveChannelMember(workspaceSlug, channelId);
  const errorText = useApiErrorText();

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          setOpen(true);
        }}
      >
        <Users className="size-4" aria-hidden />
        {t('members')}
      </Button>
      <Modal
        isShown={open}
        onClose={() => {
          setOpen(false);
          setPendingRemoval(null);
          setRevokedInviteIds([]);
          if (!removeMember.isPending) removeMember.reset();
        }}
        title={t('membersTitle')}
        primaryAction={
          pendingRemoval === null
            ? undefined
            : {
                label: t('removeConfirm.confirm'),
                palette: 'danger',
                onClick: () => {
                  if (removeMember.isPending) return;
                  removeMember.mutate(
                    { slug: workspaceSlug, channelId, userId: pendingRemoval.userId },
                    {
                      // Back to the roster either way: it shows the result or the refusal.
                      onSettled: () => {
                        setPendingRemoval(null);
                      },
                    },
                  );
                },
              }
        }
        secondaryAction={
          pendingRemoval === null
            ? undefined
            : {
                label: tCommon('actions.cancel'),
                onClick: () => {
                  setPendingRemoval(null);
                },
              }
        }
      >
        {pendingRemoval !== null ? (
          <div className="flex flex-col gap-3">
            <Typography as="p" className="wrap-anywhere">
              {t('removeConfirm.title', { name: pendingRemoval.name })}
            </Typography>
            <Alert palette="warning" title={t('removeConfirm.description')} />
          </div>
        ) : roster.isPending ? (
          <div role="status" aria-label={t('loadingMembers')}>
            <Skeleton className="h-10 w-full" />
          </div>
        ) : roster.isError ? (
          <div className="flex flex-col items-start gap-3">
            <Alert palette="danger" title={t('loadMembersFailed')} />
            <Button
              type="button"
              variant="secondary"
              loading={roster.isFetching}
              onClick={() => void roster.refetch()}
            >
              {t('retry')}
            </Button>
          </div>
        ) : (
          <>
            {removeMember.isError ? (
              <Alert
                palette="danger"
                title={t('removeFailed')}
                description={errorText(removeMember.error)}
              />
            ) : null}
            {roster.data.canInvite ? (
              <ChannelInviteForm
                workspaceSlug={workspaceSlug}
                channelId={channelId}
                candidates={roster.data.inviteCandidates}
                revokedInviteIds={revokedInviteIds}
              />
            ) : null}
            {open && roster.data.canInvite ? (
              <ChannelPendingInvites
                workspaceSlug={workspaceSlug}
                channelId={channelId}
                onRevoked={(inviteId) => {
                  setRevokedInviteIds((ids) => [...ids, inviteId]);
                }}
              />
            ) : null}
            <ul className="divide-y divide-line">
              {roster.data.members.map((member) => (
                <li key={member.userId} className="flex items-center justify-between gap-3 py-3">
                  <Typography className="min-w-0 wrap-anywhere">{member.name}</Typography>
                  <Typography size="caption" color="text-secondary" className="shrink-0">
                    {member.role === 'ADMIN' ? t('admin') : t('member')}
                  </Typography>
                  {member.canRemove ? (
                    <Button
                      type="button"
                      variant="secondary"
                      palette="danger"
                      aria-label={t('removeMember', { name: member.name })}
                      disabled={removeMember.isPending}
                      loading={
                        removeMember.isPending && removeMember.variables.userId === member.userId
                      }
                      onClick={() => {
                        removeMember.reset();
                        setPendingRemoval({ userId: member.userId, name: member.name });
                      }}
                    >
                      {t('remove')}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </Modal>
    </>
  );
}
