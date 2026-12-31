import type { QueryClient } from '@tanstack/react-query';
import {
  getAdminAuditQueryKey,
  getAdminStatsQueryKey,
  getAdminUsersQueryKey,
  getAdminWorkspacesQueryKey,
} from '@/shared/api';

export type UserAction = 'ban' | 'unban' | 'signOut';

/**
 * The other admin reads that show the state of a user, or that gained a journal record. They never
 * refetch by themselves (`ON_DEMAND_READ`), so they are dropped: the next visit reads them again.
 */
export function dropOtherAdminReads(queryClient: QueryClient): void {
  const lists = [
    getAdminUsersQueryKey()[0],
    getAdminStatsQueryKey()[0],
    getAdminAuditQueryKey()[0],
  ] as const;
  const workspaceCard = `${getAdminWorkspacesQueryKey()[0]}/`;
  queryClient.removeQueries({
    predicate: ({ queryKey: [first] }) =>
      typeof first === 'string' &&
      (lists.some((list) => list === first) || first.startsWith(workspaceCard)),
  });
}

/**
 * The reason typed for an action on a user. It is kept in memory, outside the admin data, so that
 * it outlives the dialog, also when Admin Mode ends and the screen is taken away. The cache is
 * emptied on sign-out.
 */
const reasonKey = (userId: string, action: UserAction) =>
  ['admin-user-reason', userId, action] as const;

export const readReason = (queryClient: QueryClient, userId: string, action: UserAction) =>
  queryClient.getQueryData<string>(reasonKey(userId, action)) ?? '';

export function keepReason(
  queryClient: QueryClient,
  userId: string,
  action: UserAction,
  reason: string,
): void {
  queryClient.setQueryDefaults(['admin-user-reason'], { gcTime: Infinity });
  queryClient.setQueryData(reasonKey(userId, action), reason);
}

export const forgetReason = (queryClient: QueryClient, userId: string, action: UserAction) => {
  queryClient.removeQueries({ queryKey: reasonKey(userId, action), exact: true });
};
