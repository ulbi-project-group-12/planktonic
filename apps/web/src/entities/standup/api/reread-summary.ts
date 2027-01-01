import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** Reads the summary again, with a read that starts now: one under way may predate the news. */
export async function rereadStandupSummary(
  queryClient: QueryClient,
  queryKey: QueryKey,
): Promise<void> {
  // `invalidate` alone joins a first load instead of replacing it.
  await queryClient.cancelQueries({ queryKey, exact: true });
  await queryClient.invalidateQueries({ queryKey, exact: true });
}
