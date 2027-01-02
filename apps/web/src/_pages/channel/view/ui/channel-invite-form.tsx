'use client';

import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getChannelListMembersQueryKey,
  getChannelListInvitesQueryKey,
  hasApiStatus,
  useApiErrorText,
  useChannelCreateInvite,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { copyTextToClipboard } from '@/shared/lib';
import { Alert, Button, Input, Select, Typography } from '@/shared/ui';

/** The chosen person and the invitation: kept above a roster that may leave the window (UL-1115). */
export function useChannelInviteDraft() {
  const [recipientId, setRecipientId] = useState('');
  const invite = useChannelCreateInvite();
  return { recipientId, setRecipientId, invite };
}

interface ChannelInviteFormProps {
  workspaceSlug: string;
  channelId: string;
  candidates: { userId: string; name: string }[];
  revokedInviteIds: string[];
  draft: ReturnType<typeof useChannelInviteDraft>;
}

export function ChannelInviteForm({
  workspaceSlug,
  channelId,
  candidates,
  revokedInviteIds,
  draft: { recipientId, setRecipientId, invite },
}: ChannelInviteFormProps) {
  const t = useTranslations('channel');
  const selectId = useId();
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const selected = candidates.find((candidate) => candidate.userId === recipientId);
  const failure = invite.isError ? (
    <Alert palette="danger" title={t('createInviteFailed')} description={errorText(invite.error)} />
  ) : null;
  const created =
    invite.isSuccess && !revokedInviteIds.includes(invite.data.id) ? (
      <InvitationLink
        key={invite.data.id}
        path={routes.channelInvite(workspaceSlug, channelId, invite.data.id)}
      />
    ) : null;
  const refetchRoster = () =>
    queryClient.invalidateQueries({
      queryKey: getChannelListMembersQueryKey(workspaceSlug, channelId),
    });

  // The reason of a refusal, or the link just created, stays on screen when the refetch that
  // follows leaves nobody to invite.
  if (candidates.length === 0) {
    return (
      <div className="flex flex-col gap-2 pb-3">
        {failure}
        {created}
        <Typography size="caption" color="text-secondary">
          {t('allJoined')}
        </Typography>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-2 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!selected || invite.isPending) return;
        invite.mutate(
          { slug: workspaceSlug, channelId, data: { recipientId: selected.userId } },
          {
            // The roster may have changed since the window opened (someone accepted an earlier
            // invitation, left the project): read it again after every answer that says so.
            onSuccess: () => {
              void refetchRoster();
              void queryClient.invalidateQueries({
                queryKey: getChannelListInvitesQueryKey(workspaceSlug, channelId),
              });
            },
            onError: (error) => {
              // 404 (recipient left the project) and 409 (already a member): the roster and the
              // candidates are stale, so read them again.
              if (hasApiStatus(error, 404) || hasApiStatus(error, 409)) {
                void refetchRoster();
              }
            },
          },
        );
      }}
    >
      <label htmlFor={selectId}>{t('selectRecipient')}</label>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <Select
            id={selectId}
            // A constant aria-label replaces the trigger's content in the accessible name,
            // so a chosen recipient would never be announced. Include the name once chosen.
            aria-label={
              selected ? `${t('selectRecipient')}: ${selected.name}` : t('selectRecipient')
            }
            options={candidates.map((candidate) => ({
              value: candidate.userId,
              label: candidate.name,
            }))}
            // Not `recipientId` itself: when the refreshed roster drops the chosen person (they
            // joined), the Select would render the raw id it can no longer resolve to a name.
            value={selected ? [selected.userId] : []}
            onValueChange={(value) => {
              // Single mode reports even the already-selected option; only a real change is a
              // new recipient, and only that discards the created link or the error on screen.
              const next = value[0] ?? '';
              if (next === recipientId) return;
              setRecipientId(next);
              invite.reset();
            }}
            placeholder={t('selectProjectMember')}
            disabled={invite.isPending}
          />
        </div>
        <Button type="submit" disabled={!selected} loading={invite.isPending}>
          {t('invite')}
        </Button>
      </div>
      {failure}
      {created}
    </form>
  );
}

function InvitationLink({ path }: { path: string }) {
  const t = useTranslations('channel');
  const [copyResult, setCopyResult] = useState<boolean>();
  const link = new URL(path, window.location.origin).href;

  return (
    <div className="flex flex-col gap-2">
      <p role="status">{t('inviteCreated')}</p>
      <Input aria-label={t('inviteLink')} value={link} readOnly />
      <Button
        className="w-fit"
        type="button"
        variant="secondary"
        onClick={() => {
          void copyTextToClipboard(link).then(setCopyResult);
        }}
      >
        {t('copyLink')}
      </Button>
      {copyResult === true ? <p role="status">{t('linkCopied')}</p> : null}
      {copyResult === false ? <p role="alert">{t('copyFailed')}</p> : null}
    </div>
  );
}
