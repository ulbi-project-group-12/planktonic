import { PRESENCE_OFFLINE_GRACE_MS } from '@app/contracts';
import type { PresenceTimings } from './presence.store.js';

/** How often a replica refreshes the entries of its own live sockets (STACK §4.5: ~25 s). */
export const PRESENCE_HEARTBEAT_MS = 25_000;

/**
 * An entry outlives two missed heartbeats and a slow third one. Only a replica that died without
 * closing its sockets leaves entries to expire; a closed socket removes its own at once.
 */
export const PRESENCE_TIMINGS: PresenceTimings = {
  entryTtlMs: 60_000,
  graceMs: PRESENCE_OFFLINE_GRACE_MS,
};
