'use client';

import type { WorkspaceRole } from '@app/contracts';
import { useTranslations } from 'next-intl';
import {
  hasApiStatus,
  isApiError,
  useApiErrorText,
  type WorkspaceListMembers200Item,
} from '@/shared/api';
import { Avatar, Chip, Table, type TableColumn } from '@/shared/ui';
import { useChangeMemberRole } from '../api/change-member-role';
import { canChangeMemberRole, type AssignableRole } from '../model/permissions';
import { MemberRoleSelect } from './member-role-select';

type MemberRow = WorkspaceListMembers200Item;

/**
 * What a refused change means to the owner, in the interface language. 403/404/409 say the
 * roster on screen is stale (the row changed, the member left, the viewer is no longer the
 * owner) — the list is refetched on settle, so the message says so instead of inviting a retry
 * that fails again.
 */
function useRoleChangeErrorMessage(): (error: unknown) => string {
  const t = useTranslations('members.roster');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  return (error) => {
    if (hasApiStatus(error, 409)) return t('changed');
    if (hasApiStatus(error, 404)) return t('left');
    // The api also answers 403 when the row already holds the chosen role (changed elsewhere).
    if (hasApiStatus(error, 403)) return t('forbidden');
    return isApiError(error) ? errorText({ code: 'server.internal' }) : tCommon('errors.network');
  };
}

interface MembersTableProps {
  members: MemberRow[];
  workspaceSlug: string;
  /** Role of the person looking at the table — decides who gets the role dropdown. */
  viewerRole: WorkspaceRole | undefined;
  onError: (message: string | undefined) => void;
}

/**
 * The member roster of the members mockup: an avatar + name column and a role pill on the
 * right — the owner gets the brand chip, read-only roles a neutral chip, and rows the
 * viewer may edit a dropdown between ADMIN and MEMBER (ADR-0002 §2). A failed change keeps
 * the row as the server holds it: the list only updates through the refetch after the request.
 */
export function MembersTable({ members, workspaceSlug, viewerRole, onError }: MembersTableProps) {
  const t = useTranslations('members');
  const roleChangeErrorMessage = useRoleChangeErrorMessage();
  const changeRole = useChangeMemberRole(workspaceSlug);

  const selectRole = (member: MemberRow, role: AssignableRole) => {
    if (changeRole.isPending) return;
    onError(undefined);
    changeRole
      .mutateAsync({ slug: workspaceSlug, userId: member.userId, data: { role } })
      .catch((error: unknown) => {
        onError(roleChangeErrorMessage(error));
      });
  };

  const columns: TableColumn<MemberRow>[] = [
    {
      id: 'member',
      header: t('roster.columnMember'),
      accessor: (member) => member.name,
      cell: (member) => (
        <div className="flex items-center gap-3">
          <Avatar name={member.name} size="ml" shape="squircle" />
          <span className="min-w-0 truncate font-medium">{member.name}</span>
        </div>
      ),
    },
    {
      id: 'role',
      header: t('roster.columnRole'),
      width: 132,
      align: 'right',
      accessor: (member) => member.role,
      cell: (member) => {
        if (canChangeMemberRole(viewerRole, member.role)) {
          return (
            <MemberRoleSelect
              memberName={member.name}
              role={member.role}
              disabled={changeRole.isPending}
              onSelect={(role) => {
                selectRole(member, role);
              }}
            />
          );
        }
        return member.role === 'OWNER' ? (
          <Chip palette="brand" fill="subtle">
            {t('roles.OWNER')}
          </Chip>
        ) : (
          <Chip fill="neutral">{t(`roles.${member.role}`)}</Chip>
        );
      },
    },
  ];

  return (
    <Table
      data={members}
      columns={columns}
      rowKey={(member) => member.userId}
      caption={t('roster.caption')}
      empty={
        <div className="px-3 py-8 text-center text-body-s text-fg-muted">{t('roster.empty')}</div>
      }
    />
  );
}
