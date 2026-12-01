'use client';

import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { isApiError, useApiErrorText, type InviteList200Item } from '@/shared/api';
import { Button, Chip, Modal, Table, type TableColumn } from '@/shared/ui';
import { useRevokeInvite } from '../api/revoke-invite';
import { browserTimeZone, formatInviteExpiresAt } from '../model/invite-time';

type ActiveInvite = InviteList200Item;

interface ActiveInvitesTableProps {
  invites: ActiveInvite[];
  workspaceSlug: string;
  now: Date;
  onError: (message: string | undefined) => void;
}

export function ActiveInvitesTable({
  invites,
  workspaceSlug,
  now,
  onError,
}: ActiveInvitesTableProps) {
  const t = useTranslations('members');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const format = useFormatter();
  const [timeZone] = useState(browserTimeZone);
  const revokeInvite = useRevokeInvite(workspaceSlug);
  const [revokeTarget, setRevokeTarget] = useState<ActiveInvite | null>(null);

  const isRevoking = (invite: ActiveInvite) =>
    revokeInvite.isPending && revokeInvite.variables.inviteId === invite.id;

  const confirmRevoke = () => {
    if (revokeTarget === null || revokeInvite.isPending) return;
    onError(undefined);
    const target = revokeTarget;
    setRevokeTarget(null);
    revokeInvite.mutateAsync({ inviteId: target.id }).catch((error: unknown) => {
      onError(
        isApiError(error) ? errorText({ code: 'server.internal' }) : tCommon('errors.network'),
      );
    });
  };

  const columns: TableColumn<ActiveInvite>[] = [
    {
      id: 'role',
      header: t('activeInvites.columnRole'),
      width: 120,
      accessor: (invite) => t(`roles.${invite.role}`),
      cell: (invite) => (
        <Chip palette={invite.role === 'ADMIN' ? 'info' : 'brand'} fill="subtle">
          {t(`roles.${invite.role}`)}
        </Chip>
      ),
    },
    {
      id: 'createdBy',
      header: t('activeInvites.columnCreatedBy'),
      accessor: (invite) => invite.createdBy.name,
      sortable: true,
    },
    {
      id: 'expiresAt',
      header: t('activeInvites.columnExpiresAt'),
      accessor: (invite) => invite.expiresAt,
      sortable: true,
      sortType: 'date',
      cell: (invite) => formatInviteExpiresAt(format, invite.expiresAt, now, timeZone),
    },
    {
      id: 'revoke',
      header: '',
      width: 152,
      align: 'right',
      cell: (invite) => (
        <Button
          variant="subtle"
          palette="danger"
          size="s"
          loading={isRevoking(invite)}
          disabled={revokeInvite.isPending}
          aria-label={t('activeInvites.revokeLabel', { role: t(`roles.${invite.role}`) })}
          onClick={() => {
            setRevokeTarget(invite);
          }}
        >
          {t('activeInvites.revoke')}
        </Button>
      ),
    },
  ];

  return (
    <>
      <Table
        data={invites}
        columns={columns}
        rowKey={(invite) => invite.id}
        caption={t('activeInvites.title')}
        empty={
          <div className="px-3 py-8 text-center text-body-s text-fg-muted">
            {t('activeInvites.empty')}
          </div>
        }
      />

      <Modal
        isShown={revokeTarget !== null}
        onClose={() => {
          setRevokeTarget(null);
        }}
        title={t('activeInvites.confirmTitle')}
        size="s"
        secondaryAction={{
          label: tCommon('actions.cancel'),
          onClick: () => {
            setRevokeTarget(null);
          },
        }}
        primaryAction={{
          label: t('activeInvites.revoke'),
          palette: 'danger',
          onClick: confirmRevoke,
        }}
      >
        {revokeTarget
          ? t('activeInvites.confirmBody', { role: t(`roles.${revokeTarget.role}`) })
          : null}
      </Modal>
    </>
  );
}
