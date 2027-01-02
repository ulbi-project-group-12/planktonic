// UL-343 against real Postgres, Redis and two api instances: reading notifications is an atomic,
// idempotent write; a foreign id is a 404; and the one transition event crosses instance borders
// through the same Redis Streams adapter production uses.
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  NOTIFICATION_READ_EVENT,
  NotificationReadAllResponse,
  NotificationReadEvent,
  NotificationReadResponse,
} from '@app/contracts';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { EVENT_TIMEOUT_MS, recordEvents } from './support/events.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });

async function user(name: string): Promise<string> {
  const created = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return created.id;
}

async function workspace() {
  const unique = randomUUID().slice(0, 8);
  const created = await stand.prisma.workspace.create({
    data: { name: `ul343-${unique}`, slug: `ul343-${unique}` },
    select: { id: true },
  });
  return created.id;
}

async function notification(userId: string, workspaceId: string, key: string, createdAt?: Date) {
  return stand.prisma.notification.create({
    data: {
      userId,
      workspaceId,
      actorId: DEFAULT_AUTHOR_ID,
      type: 'mention',
      entityType: 'MESSAGE',
      entityId: randomUUID(),
      payload: {},
      dedupeKey: key,
      ...(createdAt ? { createdAt } : {}),
    },
    select: { id: true, createdAt: true, readAt: true },
  });
}

async function patchRead(app: INestApplication, userId: string, id: string): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/notifications/${id}/read`, {
    method: 'PATCH',
    headers: { authorization: await authorization(app, userId) },
  });
}

async function patchReadAll(app: INestApplication, userId: string): Promise<Response> {
  return fetch(`${await app.getUrl()}/api/notifications/read-all`, {
    method: 'PATCH',
    headers: { authorization: await authorization(app, userId) },
  });
}

async function unreadCount(userId: string): Promise<number> {
  return stand.prisma.notification.count({ where: { userId, readAt: null } });
}

describe('notification read marks (UL-343)', () => {
  it("reads one own notification idempotently and hides somebody else's as 404", async () => {
    const [one] = stand.apps;
    const recipient = await user('recipient');
    const stranger = await user('stranger');
    const workspaceId = await workspace();
    const mine = await notification(recipient, workspaceId, 'mine');
    const foreign = await notification(stranger, workspaceId, 'foreign');

    const first = await patchRead(one!, recipient, mine.id);
    expect(first.status).toBe(200);
    const firstBody = NotificationReadResponse.parse(await first.json());
    expect(firstBody.id).toBe(mine.id);

    const repeat = await patchRead(one!, recipient, mine.id);
    expect(repeat.status).toBe(200);
    const repeatBody = NotificationReadResponse.parse(await repeat.json());
    expect(repeatBody).toEqual(firstBody);
    expect(
      (
        await stand.prisma.notification.findUniqueOrThrow({ where: { id: mine.id } })
      ).readAt?.toISOString(),
    ).toBe(firstBody.readAt);
    expect(await unreadCount(recipient)).toBe(0);

    const answer = await patchRead(one!, recipient, foreign.id);
    expect(answer.status).toBe(404);
    expect(await answer.json()).toMatchObject({ code: 'notification.not_found' });
    expect(
      (await stand.prisma.notification.findUniqueOrThrow({ where: { id: foreign.id } })).readAt,
    ).toBeNull();

    expect((await patchRead(one!, recipient, 'not-a-uuid')).status).toBe(400);
    expect((await patchRead(one!, recipient, randomUUID())).status).toBe(404);
  });

  it('delivers a read on one api instance to a socket of another instance', async () => {
    const [one, two] = stand.apps;
    const recipient = await user('cross-instance-recipient');
    const workspaceId = await workspace();
    const row = await notification(recipient, workspaceId, 'cross-instance');
    const socket = await stand.connect(two!, 'recipient on api 2', { as: recipient });
    const events = recordEvents(socket, NOTIFICATION_READ_EVENT, NotificationReadEvent.parse);

    const response = await patchRead(one!, recipient, row.id);
    expect(response.status).toBe(200);
    const body = NotificationReadResponse.parse(await response.json());

    await events.waitForCount(1);
    expect(events.events[0]).toEqual({ id: row.id, readAt: body.readAt });
  });

  it('lets exactly one of many racing single reads write the mark and emit the event', async () => {
    const [one, two] = stand.apps;
    const recipient = await user('racing-recipient');
    const workspaceId = await workspace();
    const row = await notification(recipient, workspaceId, 'race-one');
    const socket = await stand.connect(two!, 'racing recipient', { as: recipient });
    const events = recordEvents(socket, NOTIFICATION_READ_EVENT, NotificationReadEvent.parse);

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        patchRead(index % 2 === 0 ? one! : two!, recipient, row.id),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    const bodies = await Promise.all(
      responses.map(async (response) => NotificationReadResponse.parse(await response.json())),
    );
    expect(new Set(bodies.map((body) => body.readAt)).size).toBe(1);

    await events.waitForCount(1);
    await expect(events.waitForCount(2, EVENT_TIMEOUT_MS)).rejects.toThrow();
    expect(events.events).toHaveLength(1);
    expect(await unreadCount(recipient)).toBe(0);
  });

  it('reads all rows up to the click, leaves newer rows unread and repeats silently', async () => {
    const [one, two] = stand.apps;
    const recipient = await user('read-all-recipient');
    const workspaceId = await workspace();
    await notification(recipient, workspaceId, 'old-1');
    await notification(recipient, workspaceId, 'old-2');
    const other = await user('read-all-other');
    await notification(other, workspaceId, 'theirs');
    const newer = await notification(
      recipient,
      workspaceId,
      'newer',
      new Date(Date.now() + 60_000),
    );
    const socket = await stand.connect(two!, 'read-all recipient', { as: recipient });
    const events = recordEvents(socket, NOTIFICATION_READ_EVENT, NotificationReadEvent.parse);

    const response = await patchReadAll(one!, recipient);
    expect(response.status).toBe(200);
    const body = NotificationReadAllResponse.parse(await response.json());
    expect(body.readCount).toBe(2);

    await events.waitForCount(1);
    expect(events.events[0]).toEqual({ all: true, upTo: body.upTo });
    const rows = await stand.prisma.notification.findMany({
      where: { userId: recipient },
      select: { id: true, readAt: true },
    });
    expect(
      rows.filter((row) => row.id !== newer.id).map((row) => row.readAt?.toISOString()),
    ).toEqual([body.upTo, body.upTo]);
    expect(rows.find((row) => row.id === newer.id)?.readAt).toBeNull();
    expect(await unreadCount(recipient)).toBe(1);
    expect(await unreadCount(other)).toBe(1);

    // A repeat does not read the row created after the first cutoff either: that row is newer
    // than this second click too. Nothing changes, so nothing is announced again.
    const repeat = await patchReadAll(one!, recipient);
    expect(repeat.status).toBe(200);
    expect(NotificationReadAllResponse.parse(await repeat.json()).readCount).toBe(0);
    await expect(events.waitForCount(2, EVENT_TIMEOUT_MS)).rejects.toThrow();
    expect(events.events).toHaveLength(1);
    expect(await unreadCount(recipient)).toBe(1);
  });

  it('partitions racing read-alls without losing or double-reading a row', async () => {
    const [one, two] = stand.apps;
    const recipient = await user('read-all-racer');
    const workspaceId = await workspace();
    for (let index = 0; index < 5; index += 1) {
      await notification(recipient, workspaceId, `bulk-${String(index)}`);
    }

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        patchReadAll(index % 2 === 0 ? one! : two!, recipient),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    const bodies = await Promise.all(
      responses.map(async (response) => NotificationReadAllResponse.parse(await response.json())),
    );

    expect(bodies.reduce((sum, body) => sum + body.readCount, 0)).toBe(5);
    expect(await unreadCount(recipient)).toBe(0);
  });

  it('makes a single read and a read-all race without two events for one row', async () => {
    const [one, two] = stand.apps;
    const recipient = await user('mixed-racer');
    const workspaceId = await workspace();
    const row = await notification(recipient, workspaceId, 'mixed-race');
    const socket = await stand.connect(two!, 'mixed racer', { as: recipient });
    const events = recordEvents(socket, NOTIFICATION_READ_EVENT, NotificationReadEvent.parse);

    const [single, all] = await Promise.all([
      patchRead(one!, recipient, row.id),
      patchReadAll(two!, recipient),
    ]);
    expect(single.status).toBe(200);
    expect(all.status).toBe(200);
    const allBody = NotificationReadAllResponse.parse(await all.json());
    expect([0, 1]).toContain(allBody.readCount);

    await events.waitForCount(1);
    await expect(events.waitForCount(2, EVENT_TIMEOUT_MS)).rejects.toThrow();
    expect(events.events).toHaveLength(1);
    expect(await unreadCount(recipient)).toBe(0);
  });

  it("lets an impersonation session read nothing on the user's behalf (ADR-0007 §7.3)", async () => {
    const [one] = stand.apps;
    const recipient = await user('impersonated');
    const row = await notification(recipient, await workspace(), 'impersonated');
    const session = await impersonate(stand, recipient);

    for (const path of [`${row.id}/read`, 'read-all']) {
      const response = await fetch(`${await one!.getUrl()}/api/notifications/${path}`, {
        method: 'PATCH',
        headers: { authorization: session },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'impersonation.read_only' });
    }
    expect(await unreadCount(recipient)).toBe(1);
  });
});
