import { type Query, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { WORKSPACE_CHANGED_EVENT, WorkspaceChangedEvent } from '@app/contracts';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import {
  type AppSocket,
  getSocket,
  getWorkspaceGetBySlugQueryKey,
  hasApiStatus,
  registerCatchUp,
  runCatchUp,
  sessionStore,
} from '@/shared/api';

/** The workspace, its members, its invites: what a role decides and no other catch-up reads. */
const WORKSPACE_KEY = /^\/api\/workspaces\/([^/]+)(?:\/(?:members|invites))?$/;
/** Projects, their members, standup settings and channels carry what the reader may do there. */
const ROLE_BOUND_KEY =
  /^\/api\/workspaces\/([^/]+)\/(?:projects(?:\/[^/]+(?:\/(?:members|standup))?)?|channels\/[^/]+)$/;
const CHANNEL_KEY = /\/channels\/[^/]+$/;

function matches(query: Query, keys: readonly RegExp[], slug: string): boolean {
  const [first] = query.queryKey;
  if (typeof first !== 'string' || !keys.some((key) => key.exec(first)?.[1] === slug)) return false;
  // A workspace role does not decide who reads a channel: the notice of a refused one stays,
  // without a flash of its loading state.
  return !(
    CHANNEL_KEY.test(first) &&
    query.state.status === 'error' &&
    query.state.data === undefined
  );
}

/**
 * Reads again what the workspace role of the signed-in user decides (`workspace:changed`, and
 * after an own transfer). Data stays on screen meanwhile, so an open form keeps its text. A read
 * in flight may have seen the old role: it is cancelled and sent again.
 */
export async function refreshWorkspaceRole(queryClient: QueryClient, slug: string): Promise<void> {
  // Chosen once, before the cancel: a cancelled retry reverts to its error state.
  const chosen = new Set(
    queryClient.getQueryCache().findAll({
      predicate: (query) => matches(query, [WORKSPACE_KEY, ROLE_BOUND_KEY], slug),
    }),
  );
  const predicate = (query: Query) => chosen.has(query);
  await queryClient.cancelQueries({ predicate });
  await queryClient.invalidateQueries({ predicate });
}

/** `workspace:changed` (UL-877): the user's own role in a workspace, or the membership, changed. */
export function applyWorkspaceChanged(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = WorkspaceChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('workspace:changed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, kind } = parsed.data;
  if (kind === 'role') return refreshWorkspaceRole(queryClient, workspaceSlug);
  // A lost membership: the workspace alone answers 404 and closes its pages. When the 404 is
  // already on screen, another read would only flash the loading state over it.
  const queryKey = getWorkspaceGetBySlugQueryKey(workspaceSlug);
  if (hasApiStatus(queryClient.getQueryState(queryKey)?.error, 404)) return Promise.resolve();
  return queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
}

/**
 * Listens to `workspace:changed`. An event is sent at most once, so every `connect` reads the
 * workspaces, their members and invites again; the projects and channels have a catch-up of their
 * own (`subscribeToChannelAccess`). The first load of a page is not cancelled for it, which would
 * only delay the page: it is read once more when it is in, since it may have been answered before
 * the socket was there to hear of a change.
 */
export function subscribeToWorkspaceChanges(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'> & Partial<Pick<AppSocket, 'connected'>>,
): () => void {
  const onChanged = (payload: unknown) => {
    void runCatchUp(() => applyWorkspaceChanged(queryClient, payload));
  };
  // Without the refused ones: another read would flash the loading state over "not found".
  const isWorkspace = ({ queryKey: [first], state }: Query) =>
    typeof first === 'string' && WORKSPACE_KEY.test(first) && !hasApiStatus(state.error, 404);
  const catchUp = async () => {
    const loading = new Set(
      queryClient.getQueryCache().findAll({
        predicate: (query) =>
          isWorkspace(query) &&
          query.state.data === undefined &&
          query.state.fetchStatus !== 'idle',
      }),
    );
    await queryClient.invalidateQueries({ predicate: isWorkspace });
    if (loading.size === 0) return;
    await queryClient.invalidateQueries({
      predicate: (query) => loading.has(query) && isWorkspace(query),
    });
  };
  const unregisterCatchUp = registerCatchUp(catchUp);
  socket.on(WORKSPACE_CHANGED_EVENT, onChanged);
  if (socket.connected) void runCatchUp(catchUp);
  return () => {
    unregisterCatchUp();
    socket.off(WORKSPACE_CHANGED_EVENT, onChanged);
  };
}

/** One listener per app, attached only while somebody is signed in (UL-184). */
export function useWorkspaceChangedEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToWorkspaceChanges(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
