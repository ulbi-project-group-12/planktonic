'use client';

import { useState } from 'react';
import { isApiError, type InviteList200Item } from '@/shared/api';
import { Button, Chip, Modal, Table, type TableColumn } from '@/shared/ui';
import { useRevokeInvite } from '../api/revoke-invite';
import { formatInviteExpiresAt } from '../model/invite-time';
import { WORKSPACE_ROLE_LABEL } from '../model/roles';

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
        isApiError(error)
          ? 'Сервер ответил ошибкой. Попробуйте ещё раз чуть позже.'
          : 'Проверьте подключение к сети и попробуйте ещё раз.',
      );
    });
  };

  const columns: TableColumn<ActiveInvite>[] = [
    {
      id: 'role',
      header: 'Роль',
      width: 120,
      accessor: (invite) => WORKSPACE_ROLE_LABEL[invite.role],
      cell: (invite) => (
        <Chip palette={invite.role === 'ADMIN' ? 'info' : 'brand'} fill="subtle">
          {WORKSPACE_ROLE_LABEL[invite.role]}
        </Chip>
      ),
    },
    {
      id: 'createdBy',
      header: 'Кто создал',
      accessor: (invite) => invite.createdBy.name,
      sortable: true,
    },
    {
      id: 'expiresAt',
      header: 'Действует до',
      accessor: (invite) => invite.expiresAt,
      sortable: true,
      sortType: 'date',
      cell: (invite) => formatInviteExpiresAt(invite.expiresAt, now),
    },
    {
      id: 'revoke',
      header: '',
      width: 112,
      align: 'right',
      cell: (invite) => (
        <Button
          variant="subtle"
          palette="danger"
          size="s"
          loading={isRevoking(invite)}
          disabled={revokeInvite.isPending}
          aria-label={`Отозвать приглашение для роли ${WORKSPACE_ROLE_LABEL[invite.role]}`}
          onClick={() => {
            setRevokeTarget(invite);
          }}
        >
          Отозвать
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
        caption="Активные приглашения"
        empty={
          <div className="px-3 py-8 text-center text-body-s text-fg-muted">
            Нет активных приглашений
          </div>
        }
      />

      <Modal
        isShown={revokeTarget !== null}
        onClose={() => {
          setRevokeTarget(null);
        }}
        title="Отозвать приглашение?"
        size="s"
        secondaryAction={{
          label: 'Отмена',
          onClick: () => {
            setRevokeTarget(null);
          },
        }}
        primaryAction={{ label: 'Отозвать', palette: 'danger', onClick: confirmRevoke }}
      >
        {revokeTarget ? (
          <>
            Ссылка для роли «{WORKSPACE_ROLE_LABEL[revokeTarget.role]}» перестанет работать.
            Участники, которые уже приняли её, останутся в пространстве.
          </>
        ) : null}
      </Modal>
    </>
  );
}
