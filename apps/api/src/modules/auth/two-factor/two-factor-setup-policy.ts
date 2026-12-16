export const PENDING_SETUP_TTL_MS = 15 * 60_000;

/** A draft without a timestamp predates UL-487 and is expired by definition. */
export function pendingSetupExpired(pendingAt: Date | null, now = new Date()): boolean {
  return pendingAt === null || pendingAt.getTime() + PENDING_SETUP_TTL_MS <= now.getTime();
}

/** Database cutoff of the same rule, for a lazy sweep of expired drafts. */
export function pendingSetupExpiredBefore(now = new Date()): Date {
  return new Date(now.getTime() - PENDING_SETUP_TTL_MS);
}
