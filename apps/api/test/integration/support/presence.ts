// A replica that dies, and the sweeper (UL-238) that cleans up after it, without waiting out the
// entry ttl or the sweep interval in real time.
import type { INestApplication } from '@nestjs/common';
import { vi } from 'vitest';
import { PresenceService } from '../../../src/core/realtime/presence/presence.service.js';
import {
  PRESENCE_SERVICE_TIMINGS,
  type PresenceServiceTimings,
} from '../../../src/core/realtime/presence/presence.timings.js';
import {
  PRESENCE_INDEX_KEY,
  presenceEntriesKey,
} from '../../../src/core/realtime/presence/presence.store.js';
import type { Stand } from './stand.js';

/**
 * For `useStand` in a spec that sweeps by hand: the scheduled sweep never comes during a test.
 * `sweep()` returns at once while another pass runs, so next to a scheduled one an awaited sweep
 * would not mean the users are settled.
 */
export const MANUAL_SWEEP_TIMINGS: PresenceServiceTimings = {
  ...PRESENCE_SERVICE_TIMINGS,
  sweepMs: 10 * 60 * 1000,
};

/**
 * A replica that dies: its sockets go away, but its presence is never told (no `disconnect`
 * handling, no grace timer), exactly as after a `kill`.
 */
export async function crash(stand: Stand, app: INestApplication): Promise<void> {
  vi.spyOn(app.get(PresenceService), 'disconnected').mockResolvedValue(undefined);
  await stand.closeApp(app);
}

/** Moves the expiry of every entry of the user, and their index score, into the past. */
export async function ageEntries(
  stand: Stand,
  userId: string,
  socketIds?: readonly string[],
): Promise<void> {
  const key = presenceEntriesKey(userId);
  const members = socketIds ?? (await stand.redis.zRange(key, 0, -1));
  for (const member of members) await stand.redis.zAdd(key, { score: 1, value: member });
  await stand.redis.zAdd(PRESENCE_INDEX_KEY, { score: 1, value: userId.toLowerCase() });
}

/** Every live replica of the stand sweeps at the same moment. */
export async function sweepEverywhere(stand: Stand): Promise<number[]> {
  return Promise.all(stand.apps.map((app) => app.get(PresenceService).sweep()));
}
