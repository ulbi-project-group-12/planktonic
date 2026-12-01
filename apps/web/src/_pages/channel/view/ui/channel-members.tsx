'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { Users } from 'lucide-react';
import { useChannelMembers, useRemoveChannelMember } from '@/entities/channel';
import { useApiErrorText } from '@/shared/api';
import { ChannelInviteForm } from './channel-invite-form';
import { Alert, Button, Modal, Skeleton, Typography } from '@/shared/ui';

interface ChannelMembersProps {
  workspaceSlug: string;
  channelId: string;
}

export function ChannelMembers({ workspaceSlug, channelId }: ChannelMembersProps) {
  const t = useTranslations('channel');
  const [open, setOpen] = useState(false);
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
          if (!removeMember.isPending) removeMember.reset();
        }}
        title={t('membersTitle')}
      >
        {roster.isPending ? (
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
                        removeMember.mutate({
                          slug: workspaceSlug,
                          channelId,
                          userId: member.userId,
                        });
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
