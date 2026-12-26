import type { Query, QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { AdminModeResponse } from '@app/contracts';
import { isRoleLost } from '@/entities/platform-admin';
import { getAdminModeQueryKey } from '@/shared/api';

/**
 * Everything the admin area cached except the mode probe itself. Matched by the address in the
 * first key element: a card's key does not start with its list's key.
 */
export const isAdminData = ({ queryKey }: { queryKey: readonly unknown[] }) => {
  const [first] = queryKey;
  return (
    typeof first === 'string' &&
    first.startsWith('/api/admin/') &&
    first !== getAdminModeQueryKey()[0]
  );
};

/** The deadline of the open mode last seen by each client: it names the period of access. */
const periods = new WeakMap<QueryClient, string>();

/** A mode with another deadline was entered anew: nothing read before it may be shown. */
function followPeriod(queryClient: QueryClient, mode: AdminModeResponse | undefined): void {
  if (mode === undefined) return;
  if (!mode.active) {
    periods.delete(queryClient);
    return;
  }
  const before = periods.get(queryClient);
  const now = mode.expiresAt ?? '';
  periods.set(queryClient, now);
  if (before !== undefined && before !== now) queryClient.removeQueries({ predicate: isAdminData });
}

/**
 * Takes the admin data out at once. A read on screen, also one still on its way, shows the
 * refusal; a read nobody watches is removed.
 */
function forget(queryClient: QueryClient, refusal: Error): void {
  queryClient.removeQueries({
    predicate: (query) => isAdminData(query) && query.getObserversCount() === 0,
  });
  const held = queryClient.getQueryCache().findAll({
    predicate: (query) =>
      isAdminData(query) && (query.state.data !== undefined || query.state.fetchStatus !== 'idle'),
  });
  const drop = () => {
    for (const query of held) {
      query.setState({ data: undefined, error: refusal, status: 'error' });
    }
  };
  drop();
  // A cancelled read restores the state saved when it started, so the data is taken out again.
  // The cancel also keeps an answer asked for before the refusal from landing after it.
  void queryClient.cancelQueries({ predicate: (query) => held.includes(query) }).then(drop);
}

interface CacheEvent {
  type: string;
  action?: { type: string; error?: Error };
  query?: Query;
  mutation?: { options: { mutationKey?: readonly unknown[] } };
}

const isAdminCall = ({ query, mutation }: CacheEvent) =>
  query === undefined
    ? String(mutation?.options.mutationKey?.[0]).startsWith('admin')
    : isAdminData(query);

/**
 * What the answers of the api mean for the cached admin data (UL-564):
 *
 * - a 403 `platform.admin_mode_required` from anywhere closes the mode (`onModeClosed`);
 * - a 404 that says the role is gone takes the data out at once, without waiting for the mode
 *   probe, which is asked again. A 5xx or a lost network takes nothing;
 * - a mode with a new deadline drops what the period before it read.
 */
export function useAdminDataGuard(
  queryClient: QueryClient,
  isModeClosed: (error: unknown) => boolean,
  onModeClosed: () => void,
) {
  useEffect(() => {
    followPeriod(queryClient, queryClient.getQueryData(getAdminModeQueryKey()));
    // 'error' is the final failure of a query or mutation; 'failed' is each retried attempt.
    const onEvent = (event: CacheEvent) => {
      const { action, query } = event;
      // A removed query gives up its data: an observer may still hold the object, and would draw
      // it as the placeholder of the next read.
      if (event.type === 'removed' && query !== undefined && isAdminData(query)) {
        query.setState({ data: undefined });
        return;
      }
      if (event.type !== 'updated' || action === undefined) return;
      if (action.type === 'success' && query?.queryKey[0] === getAdminModeQueryKey()[0]) {
        followPeriod(queryClient, query.state.data as AdminModeResponse);
        return;
      }
      if (action.type !== 'error' && action.type !== 'failed') return;
      if (isModeClosed(action.error)) {
        onModeClosed();
      } else if (action.error && isRoleLost(action.error) && isAdminCall(event)) {
        forget(queryClient, action.error);
        void queryClient.invalidateQueries({ queryKey: getAdminModeQueryKey() });
      }
    };
    const unQuery = queryClient.getQueryCache().subscribe(onEvent);
    const unMutation = queryClient.getMutationCache().subscribe(onEvent);
    return () => {
      unQuery();
      unMutation();
    };
  }, [queryClient, isModeClosed, onModeClosed]);
}
