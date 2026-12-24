'use client';

import { useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useState } from 'react';
import { AdminModePage } from '@/_pages/admin/mode';
import { NotFoundPage } from '@/_pages/system/not-found';
import type { AdminModeResponse } from '@app/contracts';
import {
  getAdminModeQueryKey,
  getApiErrorCode,
  hasApiStatus,
  isApiError,
  useAdminMode,
  useApiErrorText,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Alert, Link, Spinner } from '@/shared/ui';
import { AdminChrome } from './admin-chrome';
import { useModeLapsed } from './use-mode-lapsed';

const isAdminModeRequired = (error: unknown) =>
  getApiErrorCode(error)?.code === 'platform.admin_mode_required';

/**
 * Everything the admin area cached except the mode probe itself. Matched by the address in the
 * first key element: a card's key does not start with its list's key.
 */
const isAdminData = ({ queryKey }: { queryKey: readonly unknown[] }) => {
  const [first] = queryKey;
  return (
    typeof first === 'string' &&
    first.startsWith('/api/admin/') &&
    first !== getAdminModeQueryKey()[0]
  );
};

/**
 * Guards everything under /admin (UL-546, ADR-0007 §2 and §4). The probe is `GET /admin/mode`:
 * the api answers 404 to an account without `platform_role`, so a non-admin sees the ordinary
 * not-found page and the admin area's existence stays hidden. An admin with the mode closed gets
 * the TOTP screen; an open mode lets the children render.
 *
 * The mode can expire mid-session: any platform request then answers 403
 * `platform.admin_mode_required`. A subscription on both caches catches that failure wherever it
 * happens (a page query, a mutation), marks the mode closed at once and re-probes it.
 */
export function AdminAccess({ children }: Readonly<{ children: ReactNode }>) {
  const t = useTranslations('admin.gate');
  const tCommon = useTranslations('common');
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const mode = useAdminMode();
  const apiErrorText = useApiErrorText();

  useEffect(() => {
    // The api said the mode is closed: show the code screen now, not after a re-probe that a
    // network failure could leave on the old `active:true`. The probe then refreshes the rest.
    const drop = () => {
      void queryClient.cancelQueries({ queryKey: getAdminModeQueryKey() });
      queryClient.setQueryData<AdminModeResponse>(getAdminModeQueryKey(), {
        active: false,
        expiresAt: null,
      });
      void queryClient.invalidateQueries({ queryKey: getAdminModeQueryKey() });
    };
    // 'error' is the final failure of a query or mutation; 'failed' is each retried attempt.
    const onEvent = (event: { type: string; action?: { type: string; error?: unknown } }) => {
      const action = event.action;
      if (
        event.type === 'updated' &&
        action !== undefined &&
        (action.type === 'error' || action.type === 'failed') &&
        isAdminModeRequired(action.error)
      ) {
        drop();
      }
    };
    const unQuery = queryClient.getQueryCache().subscribe(onEvent);
    const unMutation = queryClient.getMutationCache().subscribe(onEvent);
    return () => {
      unQuery();
      unMutation();
    };
  }, [queryClient]);

  // A cached "open" whose time was over when the gate appeared is not to be trusted: nothing of
  // the admin area is drawn until the api has answered again. Its answer is then taken as it is,
  // whatever this browser's clock says about the deadline.
  const [shownAt] = useState(() => Date.now());
  const expiresAt = mode.data?.active === true ? mode.data.expiresAt : null;
  const outdated =
    expiresAt !== null && Date.parse(expiresAt) <= shownAt && mode.dataUpdatedAt < shownAt;
  useEffect(() => {
    if (!outdated) return;
    void queryClient.invalidateQueries(
      { queryKey: getAdminModeQueryKey() },
      { cancelRefetch: false },
    );
  }, [outdated, queryClient]);

  const lapsed = useModeLapsed({
    expiresAt,
    answeredAt: mode.dataUpdatedAt,
    failed: mode.isError,
  });

  // A closed mode (exit, deadline, a 403 from any admin call) leaves no admin data behind: the
  // next entry reads everything afresh instead of a cache, and another admin on this browser sees
  // nothing the last one read.
  // The same when the role is taken away: the probe's 404.
  const closed = mode.data?.active === false;
  const denied = hasApiStatus(mode.error, 404);
  useEffect(() => {
    if (!closed && !denied) return;
    queryClient.removeQueries({ predicate: isAdminData });
  }, [closed, denied, queryClient]);

  // A denial also drops the answer of an earlier successful probe: a cached "admin" must not
  // outlive a fresh 404 (the same rule WorkspaceAccess applies to workspaces).
  useEffect(() => {
    if (!denied) return;
    queryClient
      .getQueryCache()
      .find({ queryKey: getAdminModeQueryKey() })
      ?.setState({ data: undefined });
  }, [denied, queryClient]);

  if (mode.isPending || (outdated && !mode.isError)) {
    return (
      <main className="flex min-h-full items-center justify-center">
        <Spinner size="l" />
      </main>
    );
  }

  if (mode.isError) {
    if (denied) return <NotFoundPage />;

    if (hasApiStatus(mode.error, 401)) {
      // The session gate normally redirects first; the link keeps the same return address.
      const next = `${pathname}${window.location.search}${window.location.hash}`;
      return <Link href={routes.login(next)}>{t('signIn')}</Link>;
    }

    // A failed background refetch must not replace an open admin area with an error: only a 404
    // or a 401 takes access back (and clears the data, see above).
    if (mode.data === undefined || outdated) {
      return (
        <main className="mx-auto flex min-h-full max-w-2xl flex-col justify-center p-8">
          <Alert
            palette="danger"
            title={t('checkFailed')}
            description={
              isApiError(mode.error) ? apiErrorText(mode.error) : tCommon('errors.network')
            }
            action={{ label: tCommon('actions.retry'), onClick: () => void mode.refetch() }}
          />
        </main>
      );
    }
  }

  if (!mode.data.active) return <AdminModePage />;

  return (
    <AdminChrome lapsed={lapsed} onRetry={() => void mode.refetch()}>
      {children}
    </AdminChrome>
  );
}
