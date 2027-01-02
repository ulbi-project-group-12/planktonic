'use client';

import { useTranslations } from 'next-intl';
import { type RefObject, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  useChannelMembersToManage,
  useRemoveChannelMember,
  useUpdateChannelMemberRole,
} from '@/entities/channel';
import { getApiErrorCode, useApiErrorText, hasApiStatus } from '@/shared/api';
import { ChannelInviteForm, useChannelInviteDraft } from './channel-invite-form';
import { ChannelPendingInvites } from './channel-pending-invites';
import { type DialogOpener, useExternalOpen } from './use-external-open';
import {
  Alert,
  Button,
  Chip,
  Dropdown,
  DropdownContent,
  DropdownItem,
  DropdownTrigger,
  Modal,
  Skeleton,
  Typography,
} from '@/shared/ui';

interface ChannelMembersProps {
  workspaceSlug: string;
  channelId: string;
  canManagePublicChannel: boolean;
  /** The header's `⋯` menu opens the roster (UL-1081). */
  openRef: RefObject<DialogOpener | null>;
}

export function ChannelMembers({
  workspaceSlug,
  channelId,
  canManagePublicChannel,
  openRef,
}: ChannelMembersProps) {
  const t = useTranslations('channel');
  const tMembers = useTranslations('members');
  const tCommon = useTranslations('common');
  const [open, setOpen] = useState(false);
  const [revokedInviteIds, setRevokedInviteIds] = useState<string[]>([]);
  // The member whose removal waits for confirmation: removal is destructive (the member loses the
  // channel history), so it is confirmed like archiving.
  const [pendingRemoval, setPendingRemoval] = useState<{
    userId: string;
    name: string;
    blocked?: true;
  } | null>(null);
  const inviteDraft = useChannelInviteDraft();
  const roster = useChannelMembersToManage(workspaceSlug, channelId, open);
  const removeMember = useRemoveChannelMember(workspaceSlug, channelId);
  const updateRole = useUpdateChannelMemberRole(workspaceSlug, channelId);
  const errorText = useApiErrorText();
  const show = () => {
    setOpen(true);
  };
  useExternalOpen(openRef, open, show);

  return (
    <>
      <Modal
        isShown={open}
        onClose={() => {
          setOpen(false);
          setPendingRemoval(null);
          setRevokedInviteIds([]);
          inviteDraft.setRecipientId('');
          inviteDraft.invite.reset();
          if (!removeMember.isPending) removeMember.reset();
          if (!updateRole.isPending) updateRole.reset();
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
            <Alert
              palette="warning"
              title={t(
                pendingRemoval.blocked
                  ? 'removeConfirm.descriptionBlocked'
                  : 'removeConfirm.description',
              )}
            />
          </div>
        ) : roster.isPending ? (
          <div role="status" aria-label={t('loadingMembers')}>
            <Skeleton className="h-10 w-full" />
          </div>
        ) : roster.isError &&
          (roster.data === undefined ||
            hasApiStatus(roster.error, 403) ||
            hasApiStatus(roster.error, 404)) ? (
          // A failed read in the background keeps the loaded roster and the chosen invitee.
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
            {updateRole.isError ? (
              <Alert
                palette="danger"
                title={
                  getApiErrorCode(updateRole.error)?.code === 'channel.last_admin'
                    ? t('roleChange.lastAdmin')
                    : t('roleChange.failed')
                }
              />
            ) : null}
            {roster.data.canInvite ? (
              <ChannelInviteForm
                workspaceSlug={workspaceSlug}
                channelId={channelId}
                candidates={roster.data.inviteCandidates}
                revokedInviteIds={revokedInviteIds}
                draft={inviteDraft}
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
                  <div className="min-w-0">
                    <Typography className="wrap-anywhere">{member.name}</Typography>
                    {member.blocked ? (
                      <Chip palette="danger" className="h-5 px-1.5">
                        {tMembers('blocked')}
                      </Chip>
                    ) : null}
                  </div>
                  {!member.blocked && (roster.data.canInvite || canManagePublicChannel) ? (
                    <Dropdown>
                      <DropdownTrigger>
                        <Button
                          type="button"
                          variant="secondary"
                          disabled={updateRole.isPending || removeMember.isPending}
                          loading={
                            updateRole.isPending && updateRole.variables.userId === member.userId
                          }
                          aria-label={t('roleChange.menu', { name: member.name })}
                        >
                          {member.role === 'ADMIN' ? t('admin') : t('member')}
                          <ChevronDown className="size-4" aria-hidden />
                        </Button>
                      </DropdownTrigger>
                      <DropdownContent align="end">
                        <DropdownItem
                          onSelect={() => {
                            updateRole.mutate({
                              slug: workspaceSlug,
                              channelId,
                              userId: member.userId,
                              data: { role: member.role === 'ADMIN' ? 'MEMBER' : 'ADMIN' },
                            });
                          }}
                        >
                          {member.role === 'ADMIN'
                            ? t('roleChange.demote')
                            : t('roleChange.promote')}
                        </DropdownItem>
                      </DropdownContent>
                    </Dropdown>
                  ) : (
                    <Typography size="caption" color="text-secondary" className="shrink-0">
                      {member.role === 'ADMIN' ? t('admin') : t('member')}
                    </Typography>
                  )}
                  {member.canRemove ? (
                    <Button
                      type="button"
                      variant="secondary"
                      palette="danger"
                      aria-label={t('removeMember', { name: member.name })}
                      disabled={removeMember.isPending || updateRole.isPending}
                      loading={
                        removeMember.isPending && removeMember.variables.userId === member.userId
                      }
                      onClick={() => {
                        removeMember.reset();
                        setPendingRemoval({
                          userId: member.userId,
                          name: member.name,
                          blocked: member.blocked,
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
