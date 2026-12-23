'use client';

import { useParams } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import {
  AdminLink,
  AdminLoadError,
  AdminPage,
  CardBlock,
  CardFact,
  CardSkeleton,
  JOURNALED_READ,
  NoSuchRecord,
  RefreshButton,
  useRoleLost,
} from '@/entities/platform-admin';
import { getApiErrorCode, hasApiStatus, useAdminWorkspace } from '@/shared/api';
import { routes } from '@/shared/config';
import { adminSizeParts } from '@/shared/i18n';
import { Chip, Typography } from '@/shared/ui';

/**
 * One workspace's card (UL-564): counts and owners, no name of a channel or a project (ADR-0007
 * §8). Reading it is journaled (`admin.workspace.view`).
 */
export function AdminWorkspacePage() {
  const t = useTranslations('admin.workspaces');
  const tCommon = useTranslations('admin.common');
  const format = useFormatter();
  const { workspaceId } = useParams<{ workspaceId: string }>();
  const workspace = useAdminWorkspace(workspaceId, { query: JOURNALED_READ });
  const missing = getApiErrorCode(workspace.error)?.code === 'admin.workspace_not_found';
  useRoleLost(hasApiStatus(workspace.error, 404) && !missing);
  const data = missing ? undefined : workspace.data;

  return (
    <AdminPage
      title={data?.name ?? t('title')}
      subtitle={<span className="block min-h-5">{data?.slug}</span>}
      asOf={data ? workspace.dataUpdatedAt : 0}
      back={
        <AdminLink href={routes.adminWorkspaces()} className="self-start text-body-s">
          {t('back')}
        </AdminLink>
      }
      actions={
        missing ? null : (
          <RefreshButton
            busy={workspace.isFetching}
            onRefresh={() => void workspace.refetch({ cancelRefetch: false })}
          />
        )
      }
    >
      {missing ? <NoSuchRecord text={t('notFound')} /> : null}
      {workspace.error && !missing ? (
        <AdminLoadError
          error={workspace.error}
          onRetry={() => void workspace.refetch({ cancelRefetch: false })}
        />
      ) : null}
      {workspace.isPending ? <CardSkeleton label={tCommon('loading')} /> : null}

      {data ? (
        <div className="grid grid-cols-1 items-start gap-4 desktop-s:grid-cols-2">
          <CardBlock title={t('colWorkspace')}>
            <dl className="flex flex-col gap-2">
              <CardFact label={t('created')}>
                {format.dateTime(new Date(data.createdAt), 'dateTime')}
              </CardFact>
              <CardFact label={t('members')}>{format.number(data.memberCount, 'integer')}</CardFact>
              <p className="text-caption text-fg-muted">{t('membersNote')}</p>
              <CardFact label={t('projects')}>
                {format.number(data.projectCount, 'integer')}
              </CardFact>
              <CardFact label={t('files')}>
                {format.number(...adminSizeParts(data.fileBytes))}
              </CardFact>
            </dl>
          </CardBlock>
          <CardBlock title={t('owners')}>
            {data.owners.length === 0 ? (
              <Typography as="p" size="body-s" color="text-muted">
                {t('noOwners')}
              </Typography>
            ) : (
              <ul className="flex flex-col gap-3">
                {data.owners.map((owner) => (
                  <li key={owner.id} className="flex min-w-0 flex-col items-start gap-0.5">
                    <AdminLink
                      href={routes.adminUser(owner.id)}
                      className="max-w-full text-body-s break-words"
                    >
                      {owner.name}
                    </AdminLink>
                    <span className="max-w-full text-caption break-all text-fg-muted">
                      {owner.email}
                    </span>
                    {owner.deactivatedAt === null ? null : (
                      <Chip palette="danger">{tCommon('deactivated')}</Chip>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardBlock>
        </div>
      ) : null}
    </AdminPage>
  );
}
