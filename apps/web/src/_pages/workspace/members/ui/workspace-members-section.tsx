'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  hasApiStatus,
  useWorkspaceListMembers,
  type WorkspaceListMembers200Item,
} from '@/shared/api';
import { useWorkspace } from '@/entities/workspace';
import { Alert, Badge, Skeleton, Typography } from '@/shared/ui';
import { orderMembers } from '../model/order';
import { canRemoveBlockedMember } from '../model/permissions';
import { MembersTable } from './members-table';
import { RemoveMemberDialog } from './remove-member-dialog';
import { TransferWorkspaceDialog } from './transfer-workspace-dialog';

interface WorkspaceMembersSectionProps {
  workspaceSlug: string;
}

/**
 * The member roster section of the workspace members page (UL-221): the "MEMBERS — N"
 * caption, the table and its states — loading skeleton, generic load error with retry,
 * a no-rights state for non-members and an empty roster. Role-change failures surface in
 * an alert above the table. It asks for the blocked members too (UL-1106): the api adds them only
 * for a viewer who may remove them. The other readers of this list ask without them, under a query
 * key of their own.
 */
export function WorkspaceMembersSection({ workspaceSlug }: WorkspaceMembersSectionProps) {
  const t = useTranslations('members.roster');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const members = useWorkspaceListMembers(workspaceSlug, { includeBlocked: 'true' });
  const workspace = useWorkspace(workspaceSlug);
  const [actionError, setActionError] = useState<string>();
  // The member stays set while the window closes, so its text does not blank out.
  const [transfer, setTransfer] = useState<{
    member: WorkspaceListMembers200Item;
    isShown: boolean;
  }>();
  const [removal, setRemoval] = useState<{
    member: WorkspaceListMembers200Item;
    opener: HTMLElement;
    isShown: boolean;
    removed: boolean;
    /** Every opening is a new window: nothing of an earlier attempt shows. */
    opening: number;
  }>();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const viewerRole = workspace.data?.role;
  const transferShown = transfer?.isShown ?? false;
  const openerRef = useRef<HTMLElement>(undefined);
  // The window does not return the focus by itself. The role button that opened it goes with the
  // ownership or with the member who left, before or after the window: then the heading takes it.
  useEffect(() => {
    const opener = openerRef.current;
    if (!opener || transferShown) return;
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest('[role="dialog"]')) return;
    if (opener.isConnected) {
      opener.focus();
    } else {
      openerRef.current = undefined;
      headingRef.current?.focus();
    }
  }, [viewerRole, members.data, transferShown]);
  // Removed after a lost answer, unblocked, or the viewer lost the right: nothing to confirm.
  if (
    removal?.isShown &&
    !members.data?.some(
      (member) => member.userId === removal.member.userId && canRemoveBlockedMember(member),
    )
  ) {
    setRemoval({ ...removal, isShown: false });
  }
  const memberCount = members.isSuccess ? members.data.length : 0;
  const noRights = hasApiStatus(members.error, 403) || hasApiStatus(members.error, 404);

  return (
    <section className="flex flex-col gap-4" aria-labelledby="workspace-members-heading">
      <div className="flex items-center gap-2">
        <Typography
          as="h2"
          size="h4"
          id="workspace-members-heading"
          ref={headingRef}
          tabIndex={-1}
          className="outline-none"
        >
          {t('heading')}
        </Typography>
        {memberCount > 0 ? (
          <Badge count={memberCount} variant="muted" className="text-body-xs" />
        ) : null}
      </div>

      {members.isPending ? (
        <div className="flex flex-col gap-3" role="status" aria-label={t('loading')}>
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : noRights ? (
        <Alert palette="warning" title={t('noAccess')} description={t('noAccessHint')} />
      ) : members.isError ? (
        <Alert
          palette="danger"
          title={t('loadFailed')}
          description={tCommon('errors.connection')}
          action={{
            label: tCommon('actions.retry'),
            onClick: () => {
              void members.refetch();
            },
          }}
        />
      ) : (
        <>
          {actionError ? (
            <Alert palette="danger" title={t('changeFailed')} description={actionError} />
          ) : null}
          <MembersTable
            members={orderMembers(members.data, locale)}
            workspaceSlug={workspaceSlug}
            viewerRole={viewerRole}
            onError={setActionError}
            onTransfer={(member) => {
              setActionError(undefined);
              if (document.activeElement instanceof HTMLElement) {
                openerRef.current = document.activeElement;
              }
              setTransfer({ member, isShown: true });
            }}
            onRemove={(member, opener) => {
              setActionError(undefined);
              setRemoval((last) => ({
                member,
                opener,
                isShown: true,
                removed: false,
                opening: (last?.opening ?? 0) + 1,
              }));
            }}
          />
        </>
      )}
      {/* Outside the states above: a failed refresh of the roster must not close the window. */}
      {transfer ? (
        <TransferWorkspaceDialog
          workspaceSlug={workspaceSlug}
          member={transfer.member}
          isShown={transfer.isShown}
          onClose={() => {
            setTransfer({ ...transfer, isShown: false });
          }}
        />
      ) : null}
      {removal ? (
        <RemoveMemberDialog
          key={removal.opening}
          workspaceSlug={workspaceSlug}
          member={removal.member}
          isShown={removal.isShown}
          onClose={(removed) => {
            setRemoval({ ...removal, isShown: false, removed });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            // After a removal the row may still be on screen until the list is read again.
            if (!removal.removed && removal.opener.isConnected) removal.opener.focus();
            else headingRef.current?.focus();
          }}
        />
      ) : null}
    </section>
  );
}
