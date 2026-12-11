import { type Query, type QueryClient, useQueryClient } from '@tanstack/react-query';
import {
  PRESENCE_CHANGED_EVENT,
  PresenceChangedEvent,
  type WorkspacePresenceResponse,
} from '@app/contracts';
import { useEffect } from 'react';
import { useStore } from 'zustand';
import { type AppSocket, getSocket, registerCatchUp, runCatchUp, sessionStore } from '@/shared/api';
import { WORKSPACE_PRESENCE_KEY } from '../api/use-workspace-presence';

function isPresenceQuery(query: Query): boolean {
  const [first] = query.queryKey;
  return typeof first === 'string' && WORKSPACE_PRESENCE_KEY.test(first);
}

/**
 * `presence:changed` (UL-237): one user went online or offline. Presence is per user, so every
 * cached workspace snapshot takes the change; a snapshot of a workspace the user is not in only
 * gains an id nobody looks up. No refetch of a loaded snapshot: the event is the change.
 */
export function applyPresenceChanged(queryClient: QueryClient, payload: unknown): void {
  const parsed = PresenceChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('presence:changed: ignored an invalid payload', parsed.error);
    return;
  }
  const { userId, status } = parsed.data;
  const id = userId.toLowerCase();
  queryClient.setQueriesData<WorkspacePresenceResponse>(
    { predicate: isPresenceQuery },
    (snapshot) => {
      if (!snapshot) return snapshot;
      const others = snapshot.onlineUserIds.filter((onlineId) => onlineId.toLowerCase() !== id);
      return { onlineUserIds: status === 'online' ? [...others, userId] : others };
    },
  );
}

/**
 * Reloads every cached snapshot after a connect (STACK §4.4 step 3). Required, not a precaution:
 * events are at most once, and while Redis is down an event reaches only the sockets of the
 * replica that sent it. Cancels a load in flight first, since it may have read before the change.
 */
function refetchPresence(queryClient: QueryClient): Promise<void> {
  return queryClient
    .cancelQueries({ predicate: isPresenceQuery })
    .then(() => queryClient.invalidateQueries({ predicate: isPresenceQuery }))
    .then(() => undefined);
}

/**
 * Listens to `presence:changed` and reloads the snapshots on every `connect` (the first one and
 * each reconnect). Subscribing on a live connection (a remount) reloads quietly (`runCatchUp`),
 * without the syncing banner.
 */
export function subscribeToPresence(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'> & Partial<Pick<AppSocket, 'connected'>>,
): () => void {
  const onChanged = (payload: unknown) => {
    applyPresenceChanged(queryClient, payload);
    // A snapshot still loading may have been read before this change, and with an infinite
    // staleTime nothing would correct it until the next connect: load it again.
    if (queryClient.isFetching({ predicate: isPresenceQuery }) > 0) {
      void refetchPresence(queryClient);
    }
  };
  const catchUp = () => refetchPresence(queryClient);
  const unregisterCatchUp = registerCatchUp(catchUp);
  socket.on(PRESENCE_CHANGED_EVENT, onChanged);
  if (socket.connected) void runCatchUp(catchUp);
  return () => {
    unregisterCatchUp();
    socket.off(PRESENCE_CHANGED_EVENT, onChanged);
  };
}

/** One presence listener per app, attached only while somebody is signed in (UL-184). */
export function usePresenceEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToPresence(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
