// Phase 6 exit (UL-251): presence, typing and read marks across two instances, in one scenario.
// The single features are tested in presence*.int-spec.ts, typing.int-spec.ts and
// read-updated.int-spec.ts.
//
// Nothing waits for real time. The 10 s grace is shortened and every wait is for an event or a
// state; the entry ttl and the sweep interval are skipped by ageing the entries in Redis and
// sweeping by hand; "no event" stands behind a later event (support/barrier.ts).
//
// Readiness: `stand.startApp` returns once the app reads the adapter's Redis stream, and
// `stand.connect` once the socket is in its rooms, so no event below is sent too early. Presence
// is recorded after `connect`, so the presence cases wait for it in Redis.
import { randomUUID } from 'node:crypto';
import {
  PRESENCE_CHANGED_EVENT,
  PresenceChangedEvent,
  READ_UPDATED_EVENT,
  ReadUpdatedEvent,
  TYPING_EVENT,
  TypingEvent,
  WorkspacePresenceResponseSchema,
} from '@app/contracts';
import type { INestApplication } from '@nestjs/common';
import type { Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { presenceEntriesKey } from '../../src/core/realtime/presence/presence.store.js';
import { PRESENCE_TIMINGS } from '../../src/core/realtime/presence/presence.timings.js';
import { barrier } from './support/barrier.js';
import { recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { ageEntries, crash, sweepEverywhere } from './support/presence.js';
import { useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const one = (): INestApplication => stand.apps[0]!;
const two = (): INestApplication => stand.apps[1]!;

// Both apps read this one object at the moment a socket closes. The next file gets it back.
const { graceMs } = PRESENCE_TIMINGS;
beforeAll(() => {
  PRESENCE_TIMINGS.graceMs = 150;
});
afterAll(() => {
  PRESENCE_TIMINGS.graceMs = graceMs;
});
afterEach(() => {
  vi.restoreAllMocks();
});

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

/**
 * ada, bob and carol share a workspace. ada and bob are in its project and read the channel; carol
 * is not, so she sees their presence but cannot read it.
 */
async function arrange() {
  const [ada, bob, carol] = (await Promise.all(['ada', 'bob', 'carol'].map(createUser))) as [
    string,
    string,
    string,
  ];
  const member = (userId: string) => ({ userId, role: 'MEMBER' as const });
  const slug = `it-${randomUUID().slice(0, 8)}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: [ada, bob, carol].map(member) },
      projects: {
        create: { key: 'WEB', name: 'web', members: { create: [ada, bob].map(member) } },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: slug,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
      createdById: ada,
      lastSeq: 60n,
    },
    select: { id: true },
  });
  return { ada, bob, carol, slug, channelId: channel.id };
}

/** Records the presence events `client` gets; `of` gives the statuses of one user, in order. */
function watchPresence(client: Socket) {
  const recorder = recordEvents(client, PRESENCE_CHANGED_EVENT, (payload) =>
    PresenceChangedEvent.parse(payload),
  );
  return (userId: string) =>
    recorder.events.filter((event) => event.userId === userId).map((event) => event.status);
}

/** The socket ids presence holds for the user. */
async function entriesOf(userId: string): Promise<string[]> {
  return (await stand.redis.zRange(presenceEntriesKey(userId), 0, -1)).sort();
}

async function onlineIn(app: INestApplication, slug: string, asUserId: string): Promise<string[]> {
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${slug}/presence`, {
    headers: { authorization: await authorization(app, asUserId) },
  });
  expect(response.status).toBe(200);
  return WorkspacePresenceResponseSchema.parse(await response.json()).onlineUserIds;
}

const RUNS = Array.from({ length: 10 }, (_, index) => index + 1);

describe.each(RUNS)('phase 6 on the two-instance stand (UL-251), run %i', () => {
  it(
    'keeps a user online who closes one of two sockets on different instances',
    async () => {
      const { ada, bob, carol, slug } = await arrange();
      const of = watchPresence(await stand.connect(one(), 'bob', { as: bob }));
      const first = await stand.connect(one(), 'ada-1', { as: ada });
      const second = await stand.connect(two(), 'ada-2', { as: ada });
      const control = await stand.connect(one(), 'carol', { as: carol });
      const secondId = second.id!;
      await expect.poll(() => entriesOf(ada), WAIT).toEqual([first.id!, secondId].sort());
      await expect.poll(() => [of(ada), of(carol)], WAIT).toEqual([['online'], ['online']]);

      stand.disconnect(first);
      // The server has handled the close, not only the client.
      await expect.poll(() => entriesOf(ada), WAIT).toEqual([secondId]);
      // The barrier: carol's only socket closes after ada's, on the same instance with the same
      // grace, so an offline of ada's would be decided and sent before carol's.
      stand.disconnect(control);
      await expect.poll(() => of(carol), WAIT).toEqual(['online', 'offline']);

      expect(of(ada)).toEqual(['online']);
      const online = await onlineIn(one(), slug, bob);
      expect(online).toContain(ada);
      expect(online).not.toContain(carol);
    },
    caseTimeout(5),
  );

  it(
    'takes the users of a stopped instance offline and leaves the others online',
    async () => {
      const { ada, bob, carol, slug } = await arrange();
      const observer = await stand.connect(one(), 'bob', { as: bob });
      const of = watchPresence(observer);
      // ada is on the doomed instance only; carol is there and on a surviving one.
      const doomed = await stand.startApp('test-api-3');
      await stand.connect(doomed, 'ada', { as: ada });
      const dead = await stand.connect(doomed, 'carol-dead', { as: carol });
      const live = await stand.connect(two(), 'carol-live', { as: carol });
      const deadId = dead.id!;
      const liveId = live.id!;
      await expect.poll(() => entriesOf(carol), WAIT).toEqual([deadId, liveId].sort());
      await expect.poll(() => [of(ada), of(carol)], WAIT).toEqual([['online'], ['online']]);

      await crash(stand, doomed);
      await ageEntries(stand, ada);
      await ageEntries(stand, carol, [deadId]);
      // Swept again on each attempt: a sweep is skipped while the scheduled one is still running.
      await expect
        .poll(async () => {
          await sweepEverywhere(stand);
          return [of(ada), await entriesOf(carol)];
        }, WAIT)
        .toEqual([['online', 'offline'], [liveId]]);
      await barrier(stand.apps, [observer]);

      expect(of(ada)).toEqual(['online', 'offline']);
      expect(of(carol)).toEqual(['online']);
      const online = await onlineIn(two(), slug, bob);
      expect(online).toContain(carol);
      expect(online).not.toContain(ada);
    },
    caseTimeout(4),
  );

  it(
    'delivers typing from instance 1 to a reader on instance 2 and not to a non-reader',
    async () => {
      const { ada, bob, carol, channelId } = await arrange();
      const reader = await stand.connect(two(), 'bob', { as: bob });
      const readerPresence = watchPresence(reader);
      const outsider = await stand.connect(two(), 'carol', { as: carol });
      const outsiderPresence = watchPresence(outsider);
      const typist = await stand.connect(one(), 'ada', { as: ada });
      // `typing` is volatile: a socket that is busy sending something else misses it. The
      // presence events are the only other traffic, so they are waited out first.
      await expect
        .poll(() => [readerPresence(ada), readerPresence(carol)], WAIT)
        .toEqual([['online'], ['online']]);
      await expect.poll(() => outsiderPresence(ada), WAIT).toEqual(['online']);
      const record = (client: Socket) => recordEvents(client, TYPING_EVENT, TypingEvent.parse);
      const [onReader, onOutsider, onTypist] = [record(reader), record(outsider), record(typist)];

      typist.emit(TYPING_EVENT, { channelId });
      await onReader.waitForCount(1);
      // One broadcast carries every copy, so it is out by now: the ping comes after it.
      await barrier([one()], [reader, outsider, typist]);

      expect(onReader.events).toEqual([{ channelId, userId: ada }]);
      expect(onOutsider.events).toEqual([]);
      expect(onTypist.events).toEqual([]);
    },
    caseTimeout(3),
  );

  it("sends a read on instance 1 to the same user's socket on instance 2 only", async () => {
    const { ada, bob, channelId } = await arrange();
    const tab = await stand.connect(one(), 'ada-1', { as: ada });
    const otherTab = await stand.connect(two(), 'ada-2', { as: ada });
    // bob reads the same channel, and still must not learn how far ada has read it.
    const reader = await stand.connect(two(), 'bob', { as: bob });
    const record = (client: Socket) =>
      recordEvents(client, READ_UPDATED_EVENT, ReadUpdatedEvent.parse);
    const [onTab, onOtherTab, onReader] = [record(tab), record(otherTab), record(reader)];

    const response = await fetch(`${await one().getUrl()}/api/channels/${channelId}/read`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: await authorization(one(), ada),
      },
      body: JSON.stringify({ seq: '50' }),
    });
    expect(response.status).toBe(200);
    await onOtherTab.waitForCount(1);
    await barrier([one()], [tab, otherTab, reader]);

    const mark = { channelId, lastReadSeq: '50', unreadCount: 10, mentionCount: 0 };
    expect(onOtherTab.events).toEqual([mark]);
    expect(onTab.events).toEqual([mark]);
    expect(onReader.events).toEqual([]);
  });
});
