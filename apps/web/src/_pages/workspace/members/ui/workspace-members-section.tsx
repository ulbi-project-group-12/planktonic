'use client';

import { useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { hasApiStatus, useWorkspaceListMembers } from '@/shared/api';
import { useWorkspace } from '@/entities/workspace';
import { Alert, Badge, Skeleton, Typography } from '@/shared/ui';
import { orderMembers } from '../model/order';
import { MembersTable } from './members-table';

interface WorkspaceMembersSectionProps {
  workspaceSlug: string;
}

/**
 * The member roster section of the workspace members page (UL-221): the "УЧАСТНИКИ — N"
 * caption, the table and its states — loading skeleton, generic load error with retry,
 * a no-rights state for non-members and an empty roster. Role-change failures surface in
 * an alert above the table.
 */
export function WorkspaceMembersSection({ workspaceSlug }: WorkspaceMembersSectionProps) {
  const t = useTranslations('members.roster');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const members = useWorkspaceListMembers(workspaceSlug);
  const workspace = useWorkspace(workspaceSlug);
  const [actionError, setActionError] = useState<string>();
  const memberCount = members.isSuccess ? members.data.length : 0;
  const noRights = hasApiStatus(members.error, 403) || hasApiStatus(members.error, 404);

  return (
    <section className="flex flex-col gap-4" aria-labelledby="workspace-members-heading">
      <div className="flex items-center gap-2">
        <Typography as="h2" size="h4" id="workspace-members-heading">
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
            viewerRole={workspace.data?.role}
            onError={setActionError}
          />
        </>
      )}
    </section>
  );
}
