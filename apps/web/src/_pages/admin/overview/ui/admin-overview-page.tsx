'use client';

import { useFormatter, useTranslations } from 'next-intl';
import {
  AdminLink,
  AdminLoadError,
  AdminPage,
  ON_DEMAND_READ,
  RefreshButton,
} from '@/entities/platform-admin';
import { useAdminStats } from '@/shared/api';
import { routes } from '@/shared/config';
import { adminSizeParts } from '@/shared/i18n';
import { Skeleton, Typography } from '@/shared/ui';

/**
 * The platform counters (UL-564), read when the admin asks, like the lists. There is no count of
 * suspended workspaces before UL-567.
 */
export function AdminOverviewPage() {
  const t = useTranslations('admin.overview');
  const tCommon = useTranslations('admin.common');
  const format = useFormatter();
  const stats = useAdminStats({ query: ON_DEMAND_READ });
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
      asOf={data ? Date.parse(data.generatedAt) : 0}
      actions={
        <RefreshButton
          busy={stats.isFetching}
          onRefresh={() => void stats.refetch({ cancelRefetch: false })}
        />
      }
    >
      {stats.error && !data ? null : (
        <ul className="grid grid-cols-2 gap-3 desktop-s:grid-cols-4">
          {tiles.map((tile) => {
            const body = (
              <>
                <span className="text-caption text-fg-muted">{tile.label}</span>
                {/* One height for the skeleton and the number, also one that takes two lines. */}
                <span className="flex min-h-14 items-start desktop-s:min-h-9">
                  {tile.value === undefined ? (
                    <Skeleton className="h-7 w-16" />
                  ) : (
                    <Typography
                      as="span"
                      size="h5"
                      className="min-w-0 break-words desktop-s:text-h3"
                    >
                      {tile.value}
                    </Typography>
                  )}
                </span>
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
      {/* Under the tiles: a failed refresh must not move a link. */}
      {stats.error ? (
        <AdminLoadError
          error={stats.error}
          onRetry={() => void stats.refetch({ cancelRefetch: false })}
        />
      ) : null}
      {stats.isPending ? (
        <span role="status" className="sr-only">
          {tCommon('loading')}
        </span>
      ) : null}
    </AdminPage>
  );
}
