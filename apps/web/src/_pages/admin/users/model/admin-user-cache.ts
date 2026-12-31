import type { QueryClient } from '@tanstack/react-query';
import {
  adminUser,
  type AdminUser200,
  getAdminAuditQueryKey,
  getAdminStatsQueryKey,
  getAdminUserQueryKey,
  getAdminUsersQueryKey,
  getAdminWorkspacesQueryKey,
} from '@/shared/api';

export type UserAction = 'ban' | 'unban' | 'signOut';

/**
 * The card as it is cached. `askedOrder` places what it shows among the requests of this tab: when
 * the read, or the action, whose answer it holds was sent. A counter, not the clock.
 */
export type CachedUserCard = AdminUser200 & { askedOrder?: number };

let lastOrder = 0;
export const nextOrder = () => ++lastOrder;

/** The card's read, marked with its place in the order. */
export const readUserCard =
  (userId: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<CachedUserCard> => {
    const askedOrder = nextOrder();
    return { ...(await adminUser(userId, { signal })), askedOrder };
  };

/** An action was answered after something sent later had reached the card. */
export class OvertakenAnswerError extends Error {}

/**
 * Puts an action's answer on the card, unless the card already holds something sent after the
 * action: what is true then is not known here. Such a card is not shown, and nothing reads it by
 * itself (a read is a journal record).
 */
export function applyToUserCard(
  queryClient: QueryClient,
  userId: string,
  sentOrder: number,
  change: (card: CachedUserCard) => AdminUser200,
  updatedAt: number,
): void {
  const queryKey = getAdminUserQueryKey(userId);
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  // A card that was taken out of the cache meanwhile stays out.
  if (!query) return;
  const card = query.state.data as CachedUserCard | undefined;
  if (card && (card.askedOrder ?? 0) < sentOrder) {
    queryClient.setQueryData<CachedUserCard>(
      queryKey,
      { ...change(card), askedOrder: sentOrder },
      { updatedAt },
    );
    return;
  }
  if (query.getObserversCount() === 0) {
    queryClient.removeQueries({ queryKey, exact: true });
  } else {
    query.setState({ data: undefined, error: new OvertakenAnswerError(), status: 'error' });
  }
}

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
