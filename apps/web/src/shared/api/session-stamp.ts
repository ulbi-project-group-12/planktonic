import { sessionStore } from './session';
import { getSessionGeneration } from './session-generation';

let endedSessions = 0;
sessionStore.subscribe((state, previous) => {
  if (previous.accessToken !== undefined && state.accessToken === undefined) endedSessions += 1;
});

/**
 * Names the session a request starts in: what it brings back belongs to nobody once the stamp has
 * changed. The generation alone misses a sign-out in another tab and a rejected refresh, which
 * only take the token; the count alone lags behind a sign-out of this tab until the server answers
 * it. A token refresh keeps the stamp. (The rule of the AI panel's drafts, UL-401.)
 */
export function getSessionStamp(): string {
  return `${String(getSessionGeneration())}:${String(endedSessions)}`;
}
