// UL-237: presence across two replicas. Every case opens the user's sockets on different
// instances, so a state kept in one process would fail it (STACK §4.5, §18).
//
// The grace cases never wait for the grace: a wall-clock window races the test's own database
// and handshake latency on a loaded runner, and correct service behavior then fails the test.
// Instead the stand injects a grace of ten minutes — beyond any test's lifetime — and the test
// controls the passage of time itself, as presence-sweeper.int-spec.ts does: it reads the pending
// deadline in Redis (`offlineAt` of the state hash) and spends it by hand, then runs the sweep.
// Every assertion is either a positive expectation or a read of the state the scripts produce,
// so no machine speed can change what is verified. The local grace timer never fires here: the unit
// specs pin its delay with fake timers, and the last grace case runs its Redis check by hand.
import { randomUUID } from 'node:crypto';
import {
  PRESENCE_CHANGED_EVENT,
  PresenceChangedEvent,
  WorkspacePresenceResponseSchema,
} from '@app/contracts';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import {
  PRESENCE_INDEX_KEY,
  presenceEntriesKey,
  presenceStateKey,
} from '../../src/core/realtime/presence/presence.store.js';
import { PresenceConnection } from '../../src/core/realtime/presence/presence.connection.js';
import { PresenceService } from '../../src/core/realtime/presence/presence.service.js';
import { barrier } from './support/barrier.js';
import { recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { MANUAL_SWEEP_TIMINGS, sweepEverywhere } from './support/presence.js';
import { useStand } from './support/stand.js';
import { WAIT, caseTimeout } from './support/wait.js';

// The injected clocks (the stand applies them to every app): production values, except the grace
// and the scheduled sweep.
// Ten minutes is forever for a test — the local settle timer never fires inside one — so the
// grace cases below advance time themselves and assert on state, never on wall clock.
const stand = useStand({
  instances: ['stand-1', 'stand-2'],
  presenceTimings: { ...MANUAL_SWEEP_TIMINGS, graceMs: 10 * 60 * 1000 },
});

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

/** Connects, and resolves once presence is done with the new socket, any announcement included. */
async function connectRecorded(index: 0 | 1, label: string, userId: string) {
  const connected = vi.spyOn(app(index).get(PresenceService), 'connected');
  const client = await stand.connect(app(index), label, { as: userId });
  await expect
    .poll(() => connected.mock.calls.some(([socket]) => socket.id === client.id), WAIT)
    .toBe(true);
  await Promise.all(connected.mock.results.map((result) => result.value as Promise<void>));
  connected.mockRestore();
  return client;
}

/** Closes the socket, and resolves once presence is done with it, a grace timer included. */
async function disconnectRecorded(index: 0 | 1, client: Awaited<ReturnType<typeof stand.connect>>) {
  // The id is gone from the client once it disconnects.
  const { id } = client;
  const disconnected = vi.spyOn(app(index).get(PresenceService), 'disconnected');
  stand.disconnect(client);
  await expect
    .poll(() => disconnected.mock.calls.some(([socket]) => socket.id === id), WAIT)
    .toBe(true);
  await Promise.all(disconnected.mock.results.map((result) => result.value as Promise<void>));
  disconnected.mockRestore();
}

/** Live socket entries of the user in Redis. */
function entriesOf(userId: string): Promise<number> {
  return stand.redis.zCard(presenceEntriesKey(userId));
}

/** The pending grace deadline of the user, or null when no offline is being waited out. */
function graceDeadlineOf(userId: string): Promise<string | null> {
  return stand.redis.hGet(presenceStateKey(userId), 'offlineAt');
}

/** Makes the user due for the next sweep, whatever their state says. */
async function makeDue(userId: string): Promise<void> {
  await stand.redis.zAdd(PRESENCE_INDEX_KEY, { score: 1, value: userId.toLowerCase() });
}

/** Moves the user's grace deadline into the past. */
async function spendGrace(userId: string): Promise<void> {
  await stand.redis.hSet(presenceStateKey(userId), 'offlineAt', 1);
}

/** What the local grace timer asks Redis when it fires, from both replicas at the same moment. */
async function settleEverywhere(userId: string): Promise<boolean[]> {
  return Promise.all(
    stand.apps.map((instance) =>
      instance.get(PresenceConnection).run((store) => store.settle(userId)),
    ),
  );
}

async function getPresence(through: INestApplication, slug: string, userId: string) {
  return fetch(`${await through.getUrl()}/api/workspaces/${slug}/presence`, {
    headers: { authorization: await authorization(through, userId) },
  });
}

async function onlineIn(through: INestApplication, slug: string, userId: string) {
  const response = await getPresence(through, slug, userId);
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
  return { observer, events, of };
}

describe('presence on the two-instance stand', () => {
  it(
    'announces online to everyone who shares a workspace when the first socket opens',
    async () => {
      const { ada, bob, carol } = await arrange();
      const { observer, of } = await watchAsBob(bob);
      const outsider = await stand.connect(app(0), 'carol', { as: carol });
      const carolSees = recordEvents(outsider, PRESENCE_CHANGED_EVENT, (payload) =>
        PresenceChangedEvent.parse(payload),
      );

      await stand.connect(app(1), 'ada', { as: ada });

      await expect.poll(() => of(ada), WAIT).toEqual([{ userId: ada, status: 'online' }]);
      // A second socket of ada's is not a change.
      await connectRecorded(0, 'ada-2', ada);
      await barrier([app(0)], [observer, outsider]);
      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      expect(carolSees.events.filter((event) => event.userId === ada)).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    'keeps the user online when one of two sockets on different instances closes',
    async () => {
      const { ada, bob, slug } = await arrange();
      const { observer, of } = await watchAsBob(bob);
      const first = await stand.connect(app(0), 'ada-1', { as: ada });
      await stand.connect(app(1), 'ada-2', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);
      // The handshake resolves before the presence write lands: arrange is done only once both
      // entries are in Redis, or a close can race the second socket's touch and legitimately
      // arm the grace for a moment — correct behavior the case is not about.
      await expect.poll(() => entriesOf(ada), WAIT).toBe(2);

      await disconnectRecorded(0, first);
      // The release has run: one entry is left, and no grace is pending while that socket lives.
      expect(await entriesOf(ada)).toBe(1);
      expect(await graceDeadlineOf(ada)).toBeNull();
      expect(await sweepEverywhere(stand)).toEqual([0, 0]);
      await barrier(stand.apps, [observer]);

      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      expect(await onlineIn(app(0), slug, bob)).toContain(ada);
    },
    caseTimeout(3),
  );

  it(
    'announces offline once the grace period after the last socket passes, never before',
    async () => {
      const { ada, bob, slug } = await arrange();
      const { observer, of } = await watchAsBob(bob);
      const first = await stand.connect(app(0), 'ada-1', { as: ada });
      const second = await stand.connect(app(1), 'ada-2', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(2);

      // The grace starts at the last close, not at any close: after the first one nothing is
      // pending, after the second one the deadline is in the state.
      stand.disconnect(first);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(1);
      expect(await graceDeadlineOf(ada)).toBeNull();
      stand.disconnect(second);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(0);
      await expect.poll(async () => (await graceDeadlineOf(ada)) !== null, WAIT).toBe(true);

      // Before the deadline the user is online whatever looks: the sweeps settle nothing, and
      // the snapshot agrees. No clock is involved — the deadline is ten minutes away.
      await makeDue(ada);
      expect(await sweepEverywhere(stand)).toEqual([0, 0]);
      expect(of(ada)).toHaveLength(1);
      expect(await onlineIn(app(1), slug, bob)).toContain(ada);

      // The grace passes — controlled by the test, not by a timer — and the next sweep announces.
      await spendGrace(ada);
      await makeDue(ada);
      const swept = await sweepEverywhere(stand);
      await expect
        .poll(() => of(ada), WAIT)
        .toEqual([
          { userId: ada, status: 'online' },
          { userId: ada, status: 'offline' },
        ]);
      // Once between the two sweeps.
      expect(swept.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(1);
      await barrier(stand.apps, [observer]);
      expect(of(ada)).toHaveLength(2);
      expect(await onlineIn(app(1), slug, bob)).not.toContain(ada);
    },
    caseTimeout(6),
  );

  it(
    'cancels the pending offline when the user reconnects to the other instance',
    async () => {
      const { ada, bob, slug } = await arrange();
      const { observer, of } = await watchAsBob(bob);
      const before = await stand.connect(app(0), 'ada', { as: ada });
      await expect.poll(() => of(ada), WAIT).toHaveLength(1);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(1);

      // A page reload that lands on the other replica. The grace is ten minutes, so the reconnect
      // has all the time a loaded runner needs — what is verified is the cancellation itself.
      stand.disconnect(before);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(0);
      await expect.poll(async () => (await graceDeadlineOf(ada)) !== null, WAIT).toBe(true);

      await connectRecorded(1, 'ada-reloaded', ada);

      // The cancellation is a fact of the state: the entry is back and no deadline is pending,
      // so no settle — whenever it fires — can announce anything.
      await expect.poll(() => entriesOf(ada), WAIT).toBe(1);
      await expect.poll(() => graceDeadlineOf(ada), WAIT).toBeNull();
      expect(await sweepEverywhere(stand)).toEqual([0, 0]);
      await barrier(stand.apps, [observer]);

      expect(of(ada)).toEqual([{ userId: ada, status: 'online' }]);
      expect(await onlineIn(app(0), slug, bob)).toContain(ada);
    },
    caseTimeout(6),
  );

  it(
    'settles a closed socket once, after its deadline and only while no socket is back',
    async () => {
      const { ada } = await arrange();
      const first = await stand.connect(app(0), 'ada', { as: ada });
      await expect.poll(() => entriesOf(ada), WAIT).toBe(1);
      stand.disconnect(first);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(0);

      expect(await settleEverywhere(ada)).toEqual([false, false]);

      const second = await stand.connect(app(1), 'ada-reloaded', { as: ada });
      await expect.poll(() => entriesOf(ada), WAIT).toBe(1);
      await spendGrace(ada);
      expect(await settleEverywhere(ada)).toEqual([false, false]);

      stand.disconnect(second);
      await expect.poll(() => entriesOf(ada), WAIT).toBe(0);
      await spendGrace(ada);
      expect((await settleEverywhere(ada)).sort()).toEqual([false, true]);
      expect(await graceDeadlineOf(ada)).toBeNull();
    },
    caseTimeout(4),
  );

  it('lists only online members in the snapshot and hides it from non-members', async () => {
    const { ada, bob, carol, slug } = await arrange();
    await stand.connect(app(1), 'ada', { as: ada });

    // bob has no socket: he is a member who is offline.
    await expect.poll(() => onlineIn(app(0), slug, bob), WAIT).toEqual([ada]);
    expect((await getPresence(app(0), slug, carol)).status).toBe(404);
  });
});
