// UL-237: presence across two replicas. Every case opens the user's sockets on different
// instances, so a state kept in one process would fail it (STACK §4.5, §18).
import { randomUUID } from 'node:crypto';
import {
  PRESENCE_CHANGED_EVENT,
  PresenceChangedEvent,
  WorkspacePresenceResponseSchema,
} from '@app/contracts';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { presenceEntriesKey } from '../../src/core/realtime/presence/presence.store.js';
import { recordEvents } from './support/events.js';
import { accessToken, authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { WAIT } from './support/wait.js';

// Compressed presence clocks (the stand injects them into every app): the cases below exercise
// the real grace mechanism — the same Redis scripts, deadlines and ordering — without paying the
// production 10 s per case. The unit specs of the service pin the production bundle.
// 2 s, not shorter: what fits inside the grace must be the mechanism itself, so the budget also
// covers a loaded runner stalling a timer or a handshake; the cases never race their deadline.
const GRACE_MS = 2_000;
const SETTLE_MARGIN_MS = 250;
const stand = useStand({
  instances: ['stand-1', 'stand-2'],
  presenceTimings: {
    entryTtlMs: 30_000,
    graceMs: GRACE_MS,
    stateTtlMs: 60 * 60 * 1000,
    heartbeatMs: 10_000,
    sweepMs: 10_000,
    settleMarginMs: SETTLE_MARGIN_MS,
  },
});

/** Long enough for an offline that is due to have arrived. */
const AFTER_GRACE_MS = GRACE_MS + SETTLE_MARGIN_MS + 2_000;
const CASE_TIMEOUT_MS = 30_000;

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

async function createWorkspace(memberIds: readonly string[]): Promise<string> {
  const slug = `it-${randomUUID().slice(0, 8)}`;
  await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: memberIds.map((userId) => ({ userId, role: 'MEMBER' as const })) },
    },
  });
  return slug;
}

/** ada and bob share a workspace; carol is in none of theirs. */
async function arrange() {
  const [ada, bob, carol] = await Promise.all(['ada', 'bob', 'carol'].map(createUser));
  const slug = await createWorkspace([ada!, bob!]);
  await createWorkspace([carol!]);
  return { ada: ada!, bob: bob!, carol: carol!, slug };
}

function app(index: 0 | 1): INestApplication {
  return stand.apps[index]!;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getPresence(
  through: INestApplication,
  slug: string,
  userId: string,
  token?: string,
) {
  return fetch(`${await through.getUrl()}/api/workspaces/${slug}/presence`, {
    headers: { authorization: token ? `Bearer ${token}` : await authorization(through, userId) },
  });
}

async function onlineIn(through: INestApplication, slug: string, userId: string, token?: string) {
  const response = await getPresence(through, slug, userId, token);
  expect(response.status).toBe(200);
  return WorkspacePresenceResponseSchema.parse(await response.json()).onlineUserIds;
}

/** bob, signed in on stand-1, watches presence of the people he shares a workspace with. */
async function watchAsBob(bob: string) {
  const observer = await stand.connect(app(0), 'bob', { as: bob });
  const events = recordEvents(observer, PRESENCE_CHANGED_EVENT, (payload) =>
    PresenceChangedEvent.parse(payload),
  );
  // bob's own online goes to bob as well; the cases look at ada's events only.
  const of = (userId: string) => events.events.filter((event) => event.userId === userId);
  return { events, of };
}

describe('presence on the two-instance stand', () => {
  it(
    'announces online to everyone who shares a workspace when the first socket opens',
    async () => {
      const { ada, bob, carol } = await arrange();
      const { of } = await watchAsBob(bob);
      const outsider = await stand.connect(app(0), 'carol', { as: carol });
      const carolSees = recordEvents(outsider, PRESENCE_CHANGED_EVENT, (payload) =>
        PresenceChangedEvent.parse(payload),
      );

      await stand.connect(app(1), 'ada', { as: ada });

      await expect.poll(() => of(ada), WAIT).toEqual([{ userId: ada, status: 'online' }]);
      // A second socket of ada's is not a change.
      await stand.connect(app(0), 'ada-2', { as: ada });
      await delay(500);
      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      expect(carolSees.events.filter((event) => event.userId === ada)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'keeps the user online when one of two sockets on different instances closes',
    async () => {
      const { ada, bob, slug } = await arrange();
      const { of } = await watchAsBob(bob);
      const first = await stand.connect(app(0), 'ada-1', { as: ada });
      await stand.connect(app(1), 'ada-2', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);

      stand.disconnect(first);
      await delay(AFTER_GRACE_MS);

      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      expect(await onlineIn(app(0), slug, bob)).toContain(ada);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'announces offline once the grace period after the last socket passes',
    async () => {
      const { ada, bob, slug } = await arrange();
      const { of } = await watchAsBob(bob);
      const first = await stand.connect(app(0), 'ada-1', { as: ada });
      const second = await stand.connect(app(1), 'ada-2', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);
      // Mint the snapshot session before the disconnects: inside the grace only the mechanism
      // itself may take time. A Postgres session insert is preparation, and on a loaded runner
      // its latency must not push the mid-grace check past the deadline.
      const bobToken = await accessToken(app(1), bob);

      stand.disconnect(first);
      await delay(1_000);
      const closedAt = Date.now();
      stand.disconnect(second);

      // Still online during the grace period, in the snapshot as well.
      await delay(GRACE_MS / 2);
      expect(of(ada)).toHaveLength(1);
      expect(await onlineIn(app(1), slug, bob, bobToken)).toContain(ada);

      await expect
        .poll(() => of(ada), { timeout: AFTER_GRACE_MS, interval: 100 })
        .toEqual([
          { userId: ada, status: 'online' },
          { userId: ada, status: 'offline' },
        ]);
      expect(Date.now() - closedAt).toBeGreaterThanOrEqual(GRACE_MS - 200);
      expect(await onlineIn(app(1), slug, bob)).not.toContain(ada);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'announces nothing when the user reconnects to the other instance within the grace period',
    async () => {
      const { ada, bob, slug } = await arrange();
      const { of } = await watchAsBob(bob);
      const before = await stand.connect(app(0), 'ada', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);

      // Mint the reload's session before the disconnect, for the same reason: within the
      // grace only the mechanism itself — the handshake and the presence write — may take time.
      const reloadToken = await accessToken(app(1), ada);

      // A page reload that lands on the other replica. The reconnect is synchronized on the
      // close being processed in Redis (the entry released, the settle armed), not on wall
      // clock: the release-before-touch ordering the case verifies is then deterministic, and
      // the reconnect starts with the full grace ahead of it.
      stand.disconnect(before);
      await expect.poll(() => stand.redis.zCard(presenceEntriesKey(ada)), WAIT).toBe(0);
      await stand.connect(app(1), 'ada-reloaded', { token: reloadToken });
      await delay(AFTER_GRACE_MS);

      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      expect(await onlineIn(app(0), slug, bob)).toContain(ada);
    },
    CASE_TIMEOUT_MS,
  );

  it('lists only online members in the snapshot and hides it from non-members', async () => {
    const { ada, bob, carol, slug } = await arrange();
    await stand.connect(app(1), 'ada', { as: ada });

    // bob has no socket: he is a member who is offline.
    await expect.poll(() => onlineIn(app(0), slug, bob), WAIT).toEqual([ada]);
    expect((await getPresence(app(0), slug, carol)).status).toBe(404);
  });
});
