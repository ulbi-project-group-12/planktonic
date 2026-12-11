// UL-238: the presence sweeper takes the users of a replica that died without closing its sockets
// offline. The crash is a third app whose presence never hears its sockets close; instead of
// waiting out the entry ttl, the test ages the dead entries in Redis and runs the sweeps itself.
import { randomUUID } from 'node:crypto';
import { PRESENCE_CHANGED_EVENT, PresenceChangedEvent } from '@app/contracts';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  PRESENCE_INDEX_KEY,
  presenceEntriesKey,
} from '../../src/core/realtime/presence/presence.store.js';
import { PresenceService } from '../../src/core/realtime/presence/presence.service.js';
import { recordEvents } from './support/events.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['stand-1', 'stand-2'] });

async function createUser(name: string): Promise<string> {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return user.id;
}

/** ada and bob share a workspace; bob watches ada's presence from stand-1. */
async function arrange() {
  const [ada, bob] = await Promise.all(['ada', 'bob'].map(createUser));
  const slug = `it-${randomUUID().slice(0, 8)}`;
  await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: [ada!, bob!].map((userId) => ({ userId, role: 'MEMBER' as const })) },
    },
  });
  const observer = await stand.connect(stand.apps[0]!, 'bob', { as: bob });
  const events = recordEvents(observer, PRESENCE_CHANGED_EVENT, (payload) =>
    PresenceChangedEvent.parse(payload),
  );
  const of = (userId: string) => events.events.filter((event) => event.userId === userId);
  return { ada: ada!, bob: bob!, of };
}

/**
 * A replica that dies: its sockets go away, but its presence is never told (no `disconnect`
 * handling, no grace timer), exactly as after a `kill`.
 */
async function crash(app: INestApplication): Promise<void> {
  vi.spyOn(app.get(PresenceService), 'disconnected').mockResolvedValue(undefined);
  await stand.closeApp(app);
}

/** Moves the expiry of every entry of the user, and their index score, into the past. */
async function ageEntries(userId: string, socketIds?: readonly string[]): Promise<void> {
  const key = presenceEntriesKey(userId);
  const members = socketIds ?? (await stand.redis.zRange(key, 0, -1));
  for (const member of members) await stand.redis.zAdd(key, { score: 1, value: member });
  await stand.redis.zAdd(PRESENCE_INDEX_KEY, { score: 1, value: userId.toLowerCase() });
}

/** Both live replicas sweep at the same moment. */
async function sweepEverywhere(): Promise<number[]> {
  return Promise.all(stand.apps.map((app) => app.get(PresenceService).sweep()));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('presence sweeper on the two-instance stand', () => {
  it(
    'takes offline, once, a user whose only replica died',
    async () => {
      const { ada, of } = await arrange();
      const doomed = await stand.startApp('stand-3');
      await stand.connect(doomed, 'ada', { as: ada });
      await expect.poll(() => of(ada), WAIT).toEqual([{ userId: ada, status: 'online' }]);

      await crash(doomed);
      await ageEntries(ada);
      const swept = await sweepEverywhere();

      await expect.poll(() => of(ada), WAIT).toHaveLength(2);
      expect(of(ada)[1]).toEqual({ userId: ada, status: 'offline' });
      // The sweeps of both replicas (and any scheduled one) settle ada once between them.
      await delay(500);
      expect(of(ada)).toHaveLength(2);
      expect(swept.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(1);
      expect(await stand.redis.zScore(PRESENCE_INDEX_KEY, ada.toLowerCase())).toBeNull();
    },
    caseTimeout(2),
  );

  it(
    'keeps online a user who still has a live socket on another replica',
    async () => {
      const { ada, of } = await arrange();
      const doomed = await stand.startApp('stand-3');
      const dead = await stand.connect(doomed, 'ada-dead', { as: ada });
      const deadSocketId = dead.id!;
      await stand.connect(stand.apps[1]!, 'ada-live', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);

      await crash(doomed);
      await ageEntries(ada, [deadSocketId]);
      await sweepEverywhere();
      await delay(500);

      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      // The dead entry is gone, the live one stays, and ada is rescheduled for a later look.
      expect(await stand.redis.zRange(presenceEntriesKey(ada), 0, -1)).not.toContain(deadSocketId);
      expect(await stand.redis.zCard(presenceEntriesKey(ada))).toBe(1);
      expect(await stand.redis.zScore(PRESENCE_INDEX_KEY, ada.toLowerCase())).toBeGreaterThan(1);
    },
    caseTimeout(2),
  );

  it('leaves nothing to sweep for a user whose entries are still live', async () => {
    const { ada, of } = await arrange();
    await stand.connect(stand.apps[1]!, 'ada', { as: ada });
    await expect.poll(() => of(ada), WAIT).toHaveLength(1);

    expect(await sweepEverywhere()).toEqual([0, 0]);
    expect(of(ada)).toHaveLength(1);
  });
});
