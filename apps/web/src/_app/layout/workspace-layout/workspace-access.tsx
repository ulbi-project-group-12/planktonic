'use client';

import { useQueryClient } from '@tanstack/react-query';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect } from 'react';
import { useStore } from 'zustand';
import {
  PROJECT_ADDED_EVENT,
  PROJECT_REMOVED_EVENT,
  ProjectAddedEvent,
  ProjectRemovedEvent,
} from '@app/contracts';
import { NotFoundPage } from '@/_pages/system/not-found';
import {
  getSocket,
  getWorkspaceGetBySlugQueryKey,
  hasApiStatus,
  sessionStore,
  useWorkspaceGetBySlug,
} from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Link } from '@/shared/ui';

/**
 * A lost project may mean the whole workspace is lost (UL-300): `project:removed` does not say
 * which, so the workspace is read again. A 404 closes every page of it at once; any other answer
 * leaves the open page, and the text typed there, as it is. After a 404 there is nothing left to
 * close, and another read would only flash the loading state over that page.
 *
 * `project:added` opens a closed workspace again: the person came back. It is read only when it was
 * refused, or is being read now, which may still answer from before the return.
 *
 * The cancel ends a read sent before the event: a first load is otherwise joined, and its late
 * answer would win.
 */
function useRecheckOnProjectAccess(slug: string): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(() => {
    if (!signedIn) return;
    const socket = getSocket();
    const queryKey = getWorkspaceGetBySlugQueryKey(slug);
    const isRefused = () => hasApiStatus(queryClient.getQueryState(queryKey)?.error, 404);
    const recheck = () => {
      void queryClient
        .cancelQueries({ queryKey })
        .then(() => queryClient.invalidateQueries({ queryKey }));
    };
    const onProjectRemoved = (payload: unknown) => {
      const parsed = ProjectRemovedEvent.safeParse(payload);
      if (!parsed.success || parsed.data.workspaceSlug !== slug || isRefused()) return;
      recheck();
    };
    const onProjectAdded = (payload: unknown) => {
      const parsed = ProjectAddedEvent.safeParse(payload);
      if (!parsed.success || parsed.data.workspaceSlug !== slug) return;
      if (isRefused() || queryClient.isFetching({ queryKey, exact: true }) > 0) recheck();
    };
    socket.on(PROJECT_REMOVED_EVENT, onProjectRemoved);
    socket.on(PROJECT_ADDED_EVENT, onProjectAdded);
    return () => {
      socket.off(PROJECT_REMOVED_EVENT, onProjectRemoved);
      socket.off(PROJECT_ADDED_EVENT, onProjectAdded);
    };
  }, [queryClient, signedIn, slug]);
}

export function WorkspaceAccess({ slug, children }: { slug: string; children: ReactNode }) {
  const t = useTranslations('layout.workspaceAccess');
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const workspace = useWorkspaceGetBySlug(slug);
  useRecheckOnProjectAccess(slug);
  const denied = hasApiStatus(workspace.error, 404) || hasApiStatus(workspace.error, 401);

  // A refusal also drops the answer of the earlier successful check. Otherwise the cached
  // workspace would outlive it, and the next failed refetch (a 500) would count as "access was
  // granted, the network blinked" and open the workspace again.
  useEffect(() => {
    if (!denied) return;
    queryClient
      .getQueryCache()
      .find({ queryKey: getWorkspaceGetBySlugQueryKey(slug) })
      ?.setState({ data: undefined });
  }, [denied, queryClient, slug]);

  if (workspace.isPending) return <p role="status">{t('loading')}</p>;

  if (workspace.isError) {
    if (hasApiStatus(workspace.error, 404)) return <NotFoundPage />;

    if (hasApiStatus(workspace.error, 401)) {
      // The session gate normally redirects first; the link keeps the same return address.
      const next = `${pathname}${window.location.search}${window.location.hash}`;
      return <Link href={routes.login(next)}>{t('signIn')}</Link>;
    }

    // A failed background refetch (a network blip on window focus) must not replace an open
    // workspace with an error: access was granted, and only a 404 or a 401 takes it back (and
    // clears the data, see above).
    if (workspace.data === undefined) {
      return (
        <div>
          <p role="alert">{t('loadFailed')}</p>
          <Button type="button" onClick={() => void workspace.refetch()}>
            {t('retry')}
          </Button>
        </div>
      );
    }
  }

  return children;
}
