/**
 * Query options of the admin's reads: a request is sent only for something the admin did (opened
 * a page, changed the query, pressed Refresh or Retry). Lists and cards are written to the audit
 * journal (ADR-0007 §8); the counters are not, but are slow to make. So the cached answer never
 * goes stale by itself, nothing re-reads it on focus, reconnect or remount (not even after a
 * failed refresh, which leaves the data invalidated), and a failure is not repeated: an answer
 * lost on the way back may already be in the journal.
 */
export const ON_DEMAND_READ = {
  staleTime: Infinity,
  retry: false,
  refetchOnMount: false,
  // `refetchOnMount` does not cover a read that failed with nothing to show.
  retryOnMount: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;
