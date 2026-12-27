import type { Query, QueryClient } from '@tanstack/react-query';

/** Which cached reads must show nothing once the server has refused them. */
export interface RefusalRule {
  covers: (query: Query) => boolean;
  /** Whether this failure of a covered read is a refusal. */
  refuses: (error: unknown, query: Query) => boolean;
  /** A read of any query was answered with a success. */
  succeeded?: (query: Query) => void;
}

interface Keeper {
  rules: Set<RefusalRule>;
  refusals: WeakMap<Query, Error>;
  stop: (() => void) | undefined;
}

const keepers = new WeakMap<QueryClient, Keeper>();

/** Takes the data of a refused query out; the query stays failed with the refusal. */
function drop(query: Query, refusal: Error): void {
  if (query.state.data === undefined) return;
  query.setState({ data: undefined, error: refusal, status: 'error' });
}

function follow(queryClient: QueryClient, { rules, refusals }: Keeper): () => void {
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const query = event.query as Query;
    const action = event.action as { type: string; manual?: boolean; error: Error };
    // A value written by the page itself is no answer of the server.
    if (action.type === 'success' && !action.manual) {
      refusals.delete(query);
      for (const rule of rules) rule.succeeded?.(query);
      return;
    }
    if (action.type === 'error') {
      const { error } = action;
      for (const rule of rules) {
        if (rule.covers(query) && rule.refuses(error, query)) refusals.set(query, error);
      }
    }
    const refusal = refusals.get(query);
    if (refusal) drop(query, refusal);
  });
}

/**
 * Keeps the data of a refused query out of the cache until a read of it succeeds. Dropping it once
 * is not enough: cancelling a read (a new one, the last observer leaving) restores the state saved
 * for it, which is the old data when the read started before the drop or the page wrote a value
 * while it ran. So every later update is checked, and a page's own write does not revive the data.
 *
 * One cache subscription per client, whatever the number of rules; a rule added twice counts once.
 * The returned function takes the rule out. A rule that must outlive its page is never taken out:
 * it goes with the client.
 */
export function keepRefusedDataOut(queryClient: QueryClient, rule: RefusalRule): () => void {
  const keeper = keepers.get(queryClient) ?? {
    rules: new Set<RefusalRule>(),
    refusals: new WeakMap<Query, Error>(),
    stop: undefined,
  };
  keepers.set(queryClient, keeper);
  keeper.rules.add(rule);
  keeper.stop ??= follow(queryClient, keeper);
  // Refusals answered before the rule was there.
  for (const query of queryClient.getQueryCache().getAll()) {
    const { error } = query.state;
    if (error && rule.covers(query) && rule.refuses(error, query)) {
      keeper.refusals.set(query, error);
      drop(query, error);
    }
  }
  return () => {
    keeper.rules.delete(rule);
    if (keeper.rules.size > 0) return;
    keeper.stop?.();
    keeper.stop = undefined;
    // Nothing watches for a success from now on, so an old refusal cannot be trusted later.
    keeper.refusals = new WeakMap();
  };
}
