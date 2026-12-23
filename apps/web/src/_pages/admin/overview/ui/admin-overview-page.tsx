'use client';

import { useFormatter, useTranslations } from 'next-intl';
import {
  AdminLink,
  AdminLoadError,
  AdminPage,
  RefreshButton,
  useRoleLost,
} from '@/entities/platform-admin';
import { hasApiStatus, useAdminStats } from '@/shared/api';
import { routes } from '@/shared/config';
import { adminSizeParts } from '@/shared/i18n';
import { Skeleton, Typography } from '@/shared/ui';

/**
 * The platform counters (UL-564). The stats read is not journaled, so it keeps the query
 * defaults. There is no count of suspended workspaces before UL-567.
 */
export function AdminOverviewPage() {
  const t = useTranslations('admin.overview');
  const tCommon = useTranslations('admin.common');
  const format = useFormatter();
  const stats = useAdminStats();
  useRoleLost(hasApiStatus(stats.error, 404));
  const data = stats.data;

  const count = (value: number | undefined) =>
    value === undefined ? undefined : format.number(value, 'integer');
  const tiles: { label: string; value: string | undefined; href?: string }[] = [
    {
      label: t('workspaces'),
      value: count(data?.workspaces.total),
      href: routes.adminWorkspaces(),
    },
    { label: t('users'), value: count(data?.users.total), href: routes.adminUsers() },
    { label: t('active7d'), value: count(data?.users.active7d) },
    { label: t('active30d'), value: count(data?.users.active30d) },
    {
      label: t('deactivated'),
      value: count(data?.users.deactivated),
      href: `${routes.adminUsers()}?status=deactivated`,
    },
    {
      label: t('unverified'),
      value: count(data?.users.unverifiedEmail),
      href: `${routes.adminUsers()}?emailVerified=false`,
    },
    { label: t('messages'), value: count(data?.messages.last24h) },
    {
      label: t('files'),
      value: data && format.number(...adminSizeParts(data.files.readyBytes)),
    },
  ];

  return (
    <AdminPage
      title={t('title')}
      subtitle={
        // The line is kept while loading, so the tiles do not move.
        <span className="block min-h-5">
          {data
            ? t('asOf', { time: format.dateTime(new Date(data.generatedAt), 'dateTime') })
            : null}
        </span>
      }
      actions={
        <RefreshButton
          busy={stats.isFetching}
          onRefresh={() => void stats.refetch({ cancelRefetch: false })}
        />
      }
    >
      {stats.error ? (
        <AdminLoadError
          error={stats.error}
          onRetry={() => void stats.refetch({ cancelRefetch: false })}
        />
      ) : null}
      {stats.error && !data ? null : (
        <ul className="grid grid-cols-2 gap-3 desktop-s:grid-cols-4">
          {tiles.map((tile) => {
            const body = (
              <>
                <span className="text-caption text-fg-muted">{tile.label}</span>
                {tile.value === undefined ? (
                  <Skeleton className="h-8 w-16" />
                ) : (
                  <Typography as="span" size="h3" className="break-words">
                    {tile.value}
                  </Typography>
                )}
              </>
            );
            const box =
              'flex h-full min-w-0 flex-col justify-between gap-2 rounded-xl border border-line bg-surface p-4';
            return (
              <li key={tile.label} className="min-w-0">
                {tile.href === undefined ? (
                  <div className={box}>{body}</div>
                ) : (
                  <AdminLink
                    href={tile.href}
                    className={`${box} hover:border-brand-primary hover:no-underline`}
                  >
                    {body}
                  </AdminLink>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {stats.isPending ? (
        <span role="status" className="sr-only">
          {tCommon('loading')}
        </span>
      ) : null}
    </AdminPage>
  );
}
