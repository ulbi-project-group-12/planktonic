'use client';

import { type Query, type QueryClient, useQueryClient } from '@tanstack/react-query';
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

/** The server's own "no": a lost session, a lost right or a lost workspace. */
function isRefusal(error: unknown): boolean {
  return hasApiStatus(error, 401) || hasApiStatus(error, 403) || hasApiStatus(error, 404);
}

/**
 * Takes the workspace out of the cache in the moment the server refuses it, before anything else
 * can run, and keeps it out until a read succeeds. Otherwise the cached workspace would outlive the
 * refusal, and the next failed read (a 500) would count as "access was granted, the network
 * blinked" and open the workspace again. Not in an effect after the render: a read started before
 * that effect remembers the old state, and cancelling it puts the old workspace back. The same can
 * come from a read that replaced the refused one, so what a cancel puts back is dropped as well.
 */
function dropRefusedWorkspace(queryClient: QueryClient, slug: string): () => void {
  const cache = queryClient.getQueryCache();
  const [url] = getWorkspaceGetBySlugQueryKey(slug);
  let refusal: unknown;
  const drop = (query: Query) => {
    if (refusal === undefined || query.state.data === undefined) return;
    query.setState({ data: undefined, error: refusal as Error, status: 'error' });
  };
  const current = cache.find({ queryKey: getWorkspaceGetBySlugQueryKey(slug) });
  if (current && isRefusal(current.state.error)) {
    refusal = current.state.error;
    drop(current);
  }
  return cache.subscribe((event) => {
    if (event.type !== 'updated') return;
    const query = event.query as Query;
    if (query.queryKey[0] !== url) return;
    const { action } = event;
    // A value written by the page itself is no answer of the server.
    if (action.type === 'success' && !action.manual) refusal = undefined;
    if (action.type === 'error' && isRefusal(action.error)) refusal = action.error;
    drop(query);
  });
}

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
    const isRefused = () => isRefusal(queryClient.getQueryState(queryKey)?.error);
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
  useEffect(() => dropRefusedWorkspace(queryClient, slug), [queryClient, slug]);

  if (workspace.isPending) return <p role="status">{t('loading')}</p>;

  if (workspace.isError) {
    if (hasApiStatus(workspace.error, 404)) return <NotFoundPage />;

    if (hasApiStatus(workspace.error, 401)) {
      // The session gate normally redirects first; the link keeps the same return address.
      const next = `${pathname}${window.location.search}${window.location.hash}`;
      return <Link href={routes.login(next)}>{t('signIn')}</Link>;
    }

    // A failed background refetch (a network blip on window focus) must not replace an open
    // workspace with an error: access was granted, and only a refusal takes it back (and drops the
    // data, see above).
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
