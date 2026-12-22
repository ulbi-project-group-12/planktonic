import type { QueryClient } from '@tanstack/react-query';
import { getWorkspaceListQueryOptions } from '@/shared/api';
import { consumeVerificationContinuation, routes } from '@/shared/config';

/**
 * Where a fresh session goes, as after a password login: `next` when it is an in-app address,
 * otherwise the workspace list, or workspace creation for someone who has none yet. Cached
 * answers and waiting mutations belonged to whoever used this tab before, so they are dropped
 * first.
 */
export async function destinationAfterSignIn(
  queryClient: QueryClient,
  next?: string,
): Promise<string> {
  queryClient.clear();
  const destination = routes.afterLogin(next);
  if (destination !== routes.workspaces()) {
    consumeVerificationContinuation(destination);
    return destination;
  }
  const workspaces = await queryClient.query(getWorkspaceListQueryOptions()).catch(() => undefined);
  const fallback = workspaces?.length === 0 ? routes.workspaceCreate() : destination;
  consumeVerificationContinuation(fallback);
  return fallback;
}
