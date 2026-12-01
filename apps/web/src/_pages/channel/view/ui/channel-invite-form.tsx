'use client';

import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import { useChannelCreateInvite } from '@/shared/api';
import { routes } from '@/shared/config';
import { copyTextToClipboard } from '@/shared/lib';
import { Alert, Button, Input, Typography } from '@/shared/ui';

interface ChannelInviteFormProps {
  workspaceSlug: string;
  channelId: string;
  candidates: { userId: string; name: string }[];
}

export function ChannelInviteForm({
  workspaceSlug,
  channelId,
  candidates,
}: ChannelInviteFormProps) {
  const t = useTranslations('channel');
  const selectId = useId();
  const [recipientId, setRecipientId] = useState('');
  const invite = useChannelCreateInvite();
  const selected = candidates.find((candidate) => candidate.userId === recipientId);

  if (candidates.length === 0) {
    return (
      <Typography size="caption" color="text-secondary">
        {t('allJoined')}
      </Typography>
    );
  }

  return (
    <form
      className="flex flex-col gap-2 pb-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!selected || invite.isPending) return;
        invite.mutate({ slug: workspaceSlug, channelId, data: { recipientId: selected.userId } });
      }}
    >
      <label htmlFor={selectId}>{t('selectRecipient')}</label>
      <div className="flex flex-wrap gap-2">
        <select
          id={selectId}
          className="min-w-0 flex-1 rounded-xl border border-line-input bg-surface px-3 py-2 focus-visible:ring-3 focus-visible:ring-brand-ring"
          value={selected?.userId ?? ''}
          disabled={invite.isPending}
          onChange={(event) => {
            setRecipientId(event.currentTarget.value);
            invite.reset();
          }}
        >
          <option value="">{t('selectProjectMember')}</option>
          {candidates.map((candidate) => (
            <option key={candidate.userId} value={candidate.userId}>
              {candidate.name}
            </option>
          ))}
        </select>
        <Button type="submit" disabled={!selected} loading={invite.isPending}>
          {t('invite')}
        </Button>
      </div>
      {invite.isError ? <Alert palette="danger" title={t('createInviteFailed')} /> : null}
      {invite.isSuccess ? (
        <InvitationLink
          key={invite.data.id}
          path={routes.channelInvite(workspaceSlug, channelId, invite.data.id)}
        />
      ) : null}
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
