'use client';

import { keepPreviousData } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import {
  adminCell,
  AdminLink,
  AdminLoadError,
  AdminPage,
  AdminTable,
  AdminTableMessage,
  AdminTableSkeleton,
  JOURNALED_READ,
  RefreshButton,
  SearchForm,
  useAdminViewState,
  useDelayedSearch,
  useKeepFocus,
  useRoleLost,
} from '@/entities/platform-admin';
import { hasApiStatus, useAdminUsers } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Field, Pagination, PaginationStatus, Select, Typography } from '@/shared/ui';
import {
  DEFAULT_VIEW,
  initialUsersView,
  isFiltered,
  LAST_PAGE,
  PAGE_SIZE,
  USER_SORTS,
  usersParams,
  type UsersView,
} from '../model/users-view';
import { UserBadges } from './user-badges';

const SORT_LABELS = {
  newest: 'sortNewest',
  name: 'sortName',
  lastActive: 'sortLastActive',
} as const;

/**
 * The platform's users (UL-564). Every answered page is a record of the audit journal, so a
 * request follows only from what the admin does (`JOURNALED_READ`).
 */
export function AdminUsersPage() {
  const t = useTranslations('admin.users');
  const tCommon = useTranslations('admin.common');
  const format = useFormatter();
  const tick = useNow({ updateInterval: 60_000 });
  const searchParams = useSearchParams();
  const [view, patch] = useAdminViewState<UsersView>('users', (remembered) =>
    initialUsersView(searchParams, remembered),
  );

  // The overview's filter is taken into the view: left in the address, it would win over the
  // admin's later choices when they come back with the browser's Back.
  useEffect(() => {
    if (window.location.search !== '') {
      // With `null` Next.js takes the new address into its router too.
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  const search = useCallback(
    (q: string | undefined) => {
      patch({ q, page: 1 });
    },
    [patch],
  );
  useDelayedSearch(view.text, view.q, search);

  const users = useAdminUsers(usersParams(view), {
    query: { ...JOURNALED_READ, placeholderData: keepPreviousData },
  });
  useRoleLost(hasApiStatus(users.error, 404));
  const data = users.data;

  // An answer can be newer than the last tick, and the api's clock ahead of this one: nobody
  // was last active in the future.
  const now = Math.max(tick.getTime(), users.dataUpdatedAt);
  const busy = users.isFetching || users.isPlaceholderData;
  const { listRef, keep } = useKeepFocus(busy);

  // The last total is kept, so that the pager stays beside a page that failed.
  const [total, setTotal] = useState(0);
  if (data && !users.isPlaceholderData && data.total !== total) setTotal(data.total);
  const totalPages = Math.min(Math.ceil((data?.total ?? total) / PAGE_SIZE), LAST_PAGE);
  const columns = [
    t('colUser'),
    t('colEmail'),
    t('colTwoFactor'),
    t('colWorkspaces'),
    t('colLastActive'),
  ];
  const yesNo = (value: boolean) => (value ? tCommon('yes') : tCommon('no'));
  const all = { value: '', label: tCommon('all') };

  return (
    <AdminPage
      title={t('title')}
      subtitle={t('subtitle')}
      asOf={data ? users.dataUpdatedAt : 0}
      actions={
        <RefreshButton
          busy={users.isFetching}
          onRefresh={() => void users.refetch({ cancelRefetch: false })}
        />
      }
    >
      <div className="grid grid-cols-1 items-start gap-3 desktop-s:grid-cols-4">
        <div className="min-w-0 desktop-s:col-span-4">
          <SearchForm
            label={t('search')}
            value={view.text}
            onChange={(text) => {
              patch({ text });
            }}
            onSubmit={search}
          />
        </div>
        <Field label={t('status')}>
          <Select
            options={[
              all,
              { value: 'active', label: t('active') },
              { value: 'deactivated', label: tCommon('deactivated') },
            ]}
            value={[view.status]}
            onValueChange={([status]) => {
              patch({ status: (status ?? '') as UsersView['status'], page: 1 });
            }}
          />
        </Field>
        <Field label={t('emailVerified')}>
          <Select
            options={[
              all,
              { value: 'true', label: tCommon('yes') },
              { value: 'false', label: tCommon('no') },
            ]}
            value={[view.emailVerified]}
            onValueChange={([value]) => {
              patch({ emailVerified: (value ?? '') as UsersView['emailVerified'], page: 1 });
            }}
          />
        </Field>
        <Field label={t('twoFactor')}>
          <Select
            options={[all, { value: 'true', label: t('on') }, { value: 'false', label: t('off') }]}
            value={[view.twoFactor]}
            onValueChange={([value]) => {
              patch({ twoFactor: (value ?? '') as UsersView['twoFactor'], page: 1 });
            }}
          />
        </Field>
        <Field label={t('sort')}>
          <Select
            options={USER_SORTS.map((sort) => ({ value: sort, label: t(SORT_LABELS[sort]) }))}
            value={[view.sort]}
            onValueChange={([sort]) => {
              patch({ sort: (sort ?? 'newest') as UsersView['sort'], page: 1 });
            }}
          />
        </Field>
      </div>

      {users.error ? (
        <AdminLoadError
          error={users.error}
          onRetry={() => void users.refetch({ cancelRefetch: false })}
        />
      ) : null}

      <p role="status" className="sr-only">
        {data && !users.isPlaceholderData ? tCommon('found', { count: data.total }) : null}
      </p>

      <div ref={listRef} className="flex min-w-0 flex-col gap-6">
        {users.error && !data ? null : (
          <AdminTable caption={t('caption')} columns={columns} busy={busy && data !== undefined}>
            {!data ? (
              <AdminTableSkeleton columns={columns.length} label={tCommon('loading')} />
            ) : data.items.length === 0 ? (
              <AdminTableMessage columns={columns.length}>
                {isFiltered(view) || view.page > 1 ? (
                  <>
                    <span>{tCommon('nothingFound')}</span>
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={() => {
                        keep();
                        patch({ ...DEFAULT_VIEW, sort: view.sort });
                      }}
                    >
                      {tCommon('resetFilters')}
                    </Button>
                  </>
                ) : (
                  <span>{t('empty')}</span>
                )}
              </AdminTableMessage>
            ) : (
              <tbody>
                {data.items.map((user) => (
                  <tr key={user.id} className="border-t border-line">
                    <td className={`${adminCell} max-w-64 min-w-48`}>
                      <div className="flex min-w-0 flex-col items-start gap-0.5">
                        <AdminLink
                          href={routes.adminUser(user.id)}
                          className="max-w-full font-bold break-words"
                        >
                          {user.name}
                        </AdminLink>
                        <span className="max-w-full break-all text-fg-muted">{user.email}</span>
                        <UserBadges
                          platformRole={user.platformRole}
                          deactivatedAt={user.deactivatedAt}
                        />
                      </div>
                    </td>
                    <td className={adminCell}>{yesNo(user.emailVerified)}</td>
                    <td className={adminCell}>{user.twoFactorEnabled ? t('on') : t('off')}</td>
                    <td className={adminCell}>{format.number(user.workspaceCount, 'integer')}</td>
                    <td className={`${adminCell} whitespace-nowrap`}>
                      {user.lastActiveAt === null ? (
                        t('never')
                      ) : (
                        <time
                          dateTime={user.lastActiveAt}
                          title={format.dateTime(new Date(user.lastActiveAt), 'dateTime')}
                        >
                          {format.relativeTime(
                            new Date(Math.min(Date.parse(user.lastActiveAt), now)),
                            now,
                          )}
                        </time>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            )}
          </AdminTable>
        )}

        {(data !== undefined || users.error !== null) && (totalPages > 1 || view.page > 1) ? (
          <div className="flex flex-col items-center gap-3">
            <Pagination
              page={view.page}
              totalPages={Math.max(totalPages, view.page)}
              onPageChange={(page) => {
                keep();
                patch({ page });
              }}
              aria-label={t('pages')}
            />
            {data ? (
              <PaginationStatus
                shown={Math.min(view.page * PAGE_SIZE, data.total)}
                total={data.total}
                className="w-full max-w-60 items-center"
              />
            ) : null}
            {data && data.total > LAST_PAGE * PAGE_SIZE ? (
              <Typography as="p" size="caption" color="text-secondary">
                {t('narrow', { count: format.number(LAST_PAGE * PAGE_SIZE, 'integer') })}
              </Typography>
            ) : null}
          </div>
        ) : null}
      </div>
    </AdminPage>
  );
}
