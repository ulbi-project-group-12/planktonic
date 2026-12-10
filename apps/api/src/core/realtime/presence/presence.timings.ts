import { PRESENCE_OFFLINE_GRACE_MS } from '@app/contracts';
import type { PresenceTimings } from './presence.store.js';

/** How often a replica refreshes the entries of its own live sockets (STACK §4.5: ~25 s). */
export const PRESENCE_HEARTBEAT_MS = 25_000;

/**
 * An entry outlives two missed heartbeats and a slow third one. Only a replica that died without
 * closing its sockets leaves entries to expire; a closed socket removes its own at once.
 */
/**
 * The local grace timer fires this much after the Redis deadline. Node timers can fire up to 1 ms
 * early and the API and Redis clocks drift, so a check armed for exactly the grace would sometimes
 * reach Redis before the deadline, settle nothing and never retry.
 */
export const PRESENCE_SETTLE_MARGIN_MS = 250;

export const PRESENCE_TIMINGS: PresenceTimings = {
  entryTtlMs: 60_000,
  graceMs: PRESENCE_OFFLINE_GRACE_MS,
};
