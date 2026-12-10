import { PRESENCE_OFFLINE_GRACE_MS } from '@app/contracts';
import type { PresenceTimings } from './presence.store.js';

/**
 * The budget of UL-238: a replica killed without closing its sockets takes its users offline within
 * 40 s. The last heartbeat before the crash pushed the entries' expiry at most
 * {@link PRESENCE_TIMINGS}.entryTtlMs ahead; the first sweep after that expiry announces the
 * offline. So the worst case is entryTtlMs + PRESENCE_SWEEP_MS = 30 s + 10 s = 40 s.
 *
 * STACK §4.5 sketches a ~25 s heartbeat and a 30 s sweeper; with those the worst case is above a
 * minute, so both are shorter here. A heartbeat is one small script per live socket.
 */

/** How often a replica refreshes the entries of its own live sockets. */
export const PRESENCE_HEARTBEAT_MS = 10_000;

/** How often every replica sweeps the users whose entries are due (UL-238). */
export const PRESENCE_SWEEP_MS = 10_000;

/** The most users one sweep looks at; the rest wait for the next one. */
export const PRESENCE_SWEEP_BATCH = 500;

/**
 * An entry outlives two missed heartbeats and a slow third one. Only a replica that died without
 * closing its sockets leaves entries to expire; a closed socket removes its own at once.
 */
export const PRESENCE_TIMINGS: PresenceTimings = {
  entryTtlMs: 30_000,
  graceMs: PRESENCE_OFFLINE_GRACE_MS,
  stateTtlMs: 60 * 60 * 1000,
};
