'use client';

import { keepPreviousData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useFormatter, useTranslations } from 'next-intl';
import { type SyntheticEvent, useCallback, useRef, useState } from 'react';
import {
  adminCell,
  AdminLink,
  AdminLoadError,
  AdminPage,
  AdminTable,
  AdminTableMessage,
  AdminTableSkeleton,
  ON_DEMAND_READ,
  RefreshButton,
  SearchForm,
  useAdminViewState,
  useDelayedSearch,
  useKeepFocus,
  useRoleLost,
} from '@/entities/platform-admin';
import { adminWorkspaces, getAdminWorkspacesQueryKey, hasApiStatus } from '@/shared/api';
import { routes } from '@/shared/config';
import { adminSizeParts } from '@/shared/i18n';
import { cn } from '@/shared/lib';
import { Button, Field, Input, LoadMore, Select } from '@/shared/ui';
import {
  DEFAULT_VIEW,
  isFiltered,
  isStaleCursor,
  periodOf,
  WORKSPACE_SORTS,
  workspacesParams,
  type WorkspacesView,
} from '../model/workspaces-view';

const SORT_LABELS = {
  newest: 'sortNewest',
  name: 'sortName',
  members: 'sortMembers',
  storage: 'sortStorage',
} as const;

/**
 * The platform's workspaces (UL-564), paged by cursor. Every answered page is a record of the
 * audit journal: a request follows only from what the admin does, and Refresh starts over with the
 * first page instead of reading each loaded one again along old cursors.
 */
export function AdminWorkspacesPage() {
  const t = useTranslations('admin.workspaces');
  const tCommon = useTranslations('admin.common');
  const format = useFormatter();
  const queryClient = useQueryClient();
  const [view, patch] = useAdminViewState<WorkspacesView>(
    'workspaces',
    (remembered) => remembered ?? DEFAULT_VIEW,
  );
  const [periodInvalid, setPeriodInvalid] = useState(false);
  /** The key of the list that was started over because the api refused its cursor. */
  const [restarted, setRestarted] = useState<string>();

  const params = workspacesParams(view);
  const queryKey = getAdminWorkspacesQueryKey(params);
  const listId = JSON.stringify(params);
  const currentListRef = useRef(listId);
  currentListRef.current = listId;

  const list = useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal }) => ({
      ...(await adminWorkspaces(
        { ...params, ...(pageParam === undefined ? {} : { cursor: pageParam }) },
        { signal },
      )),
      // "As of" speaks of the oldest rows on screen: the first page, not the last one loaded.
      readAt: Date.now(),
    }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    ...ON_DEMAND_READ,
    placeholderData: keepPreviousData,
  });
  useRoleLost(hasApiStatus(list.error, 404));

  const { listRef, keep } = useKeepFocus(list.isFetching || list.isPlaceholderData);

  const search = useCallback(
    (q: string | undefined) => {
      patch({ q });
      setRestarted(undefined);
    },
    [patch],
  );
  useDelayedSearch(view.text, view.q, search);

  /** A change of what is asked: from the first page, with no notice left over. */
  const change = (part: Partial<WorkspacesView>) => {
    patch(part);
    setRestarted(undefined);
  };

  const fromStart = () => void queryClient.resetQueries({ queryKey, exact: true });

  const refresh = () => {
    // Asked of the client, not of the last render: a second press must not abort and resend.
    if (queryClient.isFetching({ queryKey, exact: true }) > 0) return;
    setRestarted(undefined);
    fromStart();
  };

  const loadMore = async () => {
    keep();
    const result = await list.fetchNextPage({ cancelRefetch: false });
    if (currentListRef.current !== listId) return;
    if (!isStaleCursor(result.error)) {
      // A further page arrived: a later gone cursor is a new one, not the same again.
      if (result.isSuccess) setRestarted(undefined);
      return;
    }
    // Once in a row: a second gone cursor right after starting over is shown as an error.
    if (restarted === listId) return;
    setRestarted(listId);
    fromStart();
  };

  const applyPeriod = (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const period = periodOf(view.from, view.to);
    setPeriodInvalid(period === null);
    if (period !== null) change(period);
  };

  // A workspace that moved down between two pages comes twice: only its newer copy is drawn.
  const loaded = list.data?.pages.flatMap((page) => page.items) ?? [];
  const lastAt = new Map(loaded.map((workspace, index) => [workspace.id, index]));
  const rows = loaded.filter((workspace, index) => lastAt.get(workspace.id) === index);
  const columns = [
    t('colWorkspace'),
    t('colCreated'),
    t('colMembers'),
    t('colProjects'),
    t('colFiles'),
  ];
  const staleCursorAgain = list.isFetchNextPageError && isStaleCursor(list.error);
  // A name, a member count and a size can change while the admin pages; the creation cannot.
  const unstable = view.sort !== 'newest';

  return (
    <AdminPage
      title={t('title')}
      subtitle={t('subtitle')}
      asOf={list.data?.pages[0]?.readAt ?? 0}
      actions={<RefreshButton busy={list.isFetching} onRefresh={refresh} />}
    >
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 items-start gap-3 desktop-s:grid-cols-3">
          <div className="min-w-0 desktop-s:col-span-2">
            <SearchForm
              label={t('search')}
              value={view.text}
              onChange={(text) => {
                patch({ text });
              }}
              onSubmit={search}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <Field label={t('sort')}>
              <Select
                options={WORKSPACE_SORTS.map((sort) => ({
                  value: sort,
                  label: t(SORT_LABELS[sort]),
                }))}
                value={[view.sort]}
                onValueChange={([sort]) => {
                  change({ sort: (sort ?? 'newest') as WorkspacesView['sort'] });
                }}
              />
            </Field>
            {/* The place is kept, so choosing an order does not move the dates below. */}
            <p className={cn('text-caption text-fg-muted', !unstable && 'invisible')}>
              {t('sortNote')}
            </p>
          </div>
        </div>
        <form onSubmit={applyPeriod} noValidate>
          <div className="grid grid-cols-1 items-end gap-3 desktop-s:grid-cols-3">
            <Field label={t('from')}>
              <Input
                type="datetime-local"
                value={view.from}
                onChange={(event) => {
                  patch({ from: event.target.value });
                  setPeriodInvalid(false);
                }}
              />
            </Field>
            <Field label={t('to')}>
              <Input
                type="datetime-local"
                value={view.to}
                onChange={(event) => {
                  patch({ to: event.target.value });
                  setPeriodInvalid(false);
                }}
              />
            </Field>
            <Button type="submit" variant="secondary" className="justify-self-start">
              {t('apply')}
            </Button>
          </div>
          <p role="alert" className="min-h-5 pt-1 text-caption text-danger">
            {periodInvalid ? t('periodInvalid') : null}
          </p>
        </form>
        <p role="status" className="min-h-5 text-body-s text-fg-secondary">
          {restarted === listId ? t('listChanged') : null}
        </p>
      </div>

      {list.error && !list.isFetchNextPageError ? (
        <AdminLoadError error={list.error} onRetry={refresh} />
      ) : null}

      <p className="sr-only" role="status">
        {list.data && !list.isPlaceholderData ? tCommon('shown', { count: rows.length }) : null}
      </p>

      <div ref={listRef} className="flex min-w-0 flex-col gap-6">
        {list.error && !list.data ? null : (
          <AdminTable caption={t('caption')} columns={columns} busy={list.isPlaceholderData}>
            {!list.data ? (
              <AdminTableSkeleton columns={columns.length} label={tCommon('loading')} />
            ) : rows.length === 0 ? (
              <AdminTableMessage columns={columns.length}>
                {isFiltered(view) ? (
                  <>
                    <span>{tCommon('nothingFound')}</span>
                    <Button
                      variant="secondary"
                      size="s"
                      onClick={() => {
                        keep();
                        change({ ...DEFAULT_VIEW, sort: view.sort });
                        setPeriodInvalid(false);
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
                {rows.map((workspace) => (
                  <tr key={workspace.id} className="border-t border-line">
                    <td className={`${adminCell} max-w-64 min-w-48`}>
                      <div className="flex min-w-0 flex-col items-start gap-0.5">
                        <AdminLink
                          href={routes.adminWorkspace(workspace.id)}
                          className="max-w-full font-bold break-words"
                        >
                          {workspace.name}
                        </AdminLink>
                        <span className="max-w-full break-all text-fg-muted">{workspace.slug}</span>
                      </div>
                    </td>
                    <td className={`${adminCell} whitespace-nowrap`}>
                      {format.dateTime(new Date(workspace.createdAt), 'date')}
                    </td>
                    <td className={adminCell}>{format.number(workspace.memberCount, 'integer')}</td>
                    <td className={adminCell}>
                      {format.number(workspace.projectCount, 'integer')}
                    </td>
                    <td className={`${adminCell} whitespace-nowrap`}>
                      {format.number(...adminSizeParts(workspace.fileBytes))}
                    </td>
                  </tr>
                ))}
              </tbody>
            )}
          </AdminTable>
        )}

        {list.isFetchNextPageError ? (
          <AdminLoadError
            error={list.error}
            onRetry={staleCursorAgain ? refresh : () => void loadMore()}
          />
        ) : null}
        {list.hasNextPage && !list.isPlaceholderData && !list.isFetchNextPageError ? (
          <LoadMore onLoadMore={() => void loadMore()} loading={list.isFetchingNextPage} />
        ) : null}
      </div>
    </AdminPage>
  );
}
