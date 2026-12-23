/**
 * Query options of an admin read that the api writes to the audit journal (every list page and
 * every card, ADR-0007 §8). Such a request is sent only for something the admin did: opened a
 * page, changed the query or pressed Refresh or Retry. So the cached answer never goes stale by
 * itself, nothing re-reads it on focus, reconnect or remount (not even after a failed refresh,
 * which leaves the data invalidated), and a failure is not repeated: an answer lost on the way
 * back may already be in the journal.
 */
export const JOURNALED_READ = {
  staleTime: Infinity,
  retry: false,
  refetchOnMount: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
