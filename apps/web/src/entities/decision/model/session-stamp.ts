import { getSessionGeneration, sessionStore } from '@/shared/api';

let sessionsLost = 0;
sessionStore.subscribe((state, previous) => {
  if (previous.accessToken !== undefined && state.accessToken === undefined) sessionsLost += 1;
});

/**
 * Names the session this tab is in now: compare it before and after a request, so that a late
 * answer of an ended session reaches nobody. The generation alone misses a sign-out in another
 * tab, which only takes the token.
 *
 * TODO(UL-839): the same function comes to `@/shared/api`; delete this file then and import it
 * from there.
 */
export function getSessionStamp(): string {
  return `${String(getSessionGeneration())}:${String(sessionsLost)}`;
}
