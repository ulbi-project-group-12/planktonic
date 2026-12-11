import { useQuery } from '@tanstack/react-query';
import {
  type PresenceStatus,
  type WorkspacePresenceResponse,
  WorkspacePresenceResponseSchema,
} from '@app/contracts';
import { useCallback } from 'react';
import { apiFetch } from '@/shared/api';

/**
 * `GET /api/workspaces/:slug/presence` (UL-237): the members online right now. Not in the
 * generated client yet, so it is called here by hand, with the same key shape orval uses; the
 * answer is checked against the contract.
 */
export function getWorkspacePresenceQueryKey(slug: string) {
  return [`/api/workspaces/${slug}/presence`] as const;
}

/** Matches the key of any workspace's presence snapshot; group 1 is the slug. */
export const WORKSPACE_PRESENCE_KEY = /^\/api\/workspaces\/([^/]+)\/presence$/;

export async function fetchWorkspacePresence(
  slug: string,
  signal?: AbortSignal,
): Promise<WorkspacePresenceResponse> {
  const body = await apiFetch<unknown>(`/api/workspaces/${encodeURIComponent(slug)}/presence`, {
    method: 'GET',
    signal,
  });
  return WorkspacePresenceResponseSchema.parse(body);
}

/**
 * The presence of a workspace's members as a lookup: `presenceOf(userId)` is `online` or
 * `offline`, or `undefined` while the snapshot is not loaded (no dot rather than a wrong one).
 * Server data, so it lives in TanStack Query (STACK §3.3): the snapshot loads here, and
 * `presence:changed` and the reconnect catch-up (`subscribeToPresence`) keep it current.
 */
export function useWorkspacePresence(slug: string, enabled = true) {
  const query = useQuery({
    queryKey: getWorkspacePresenceQueryKey(slug),
    queryFn: ({ signal }) => fetchWorkspacePresence(slug, signal),
    enabled,
    // Events keep it fresh; a refetch on focus would only repeat what they said.
    staleTime: Infinity,
  });
  const online = query.data?.onlineUserIds;
  const presenceOf = useCallback(
    (userId: string): PresenceStatus | undefined => {
      if (!online) return undefined;
      const id = userId.toLowerCase();
      return online.some((onlineId) => onlineId.toLowerCase() === id) ? 'online' : 'offline';
    },
    [online],
  );
  return { ...query, presenceOf };
}
