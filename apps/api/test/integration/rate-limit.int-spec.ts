// UL-417: per-user limits live in Redis, so the two api replicas count against the same buckets.
// A counter in each process's memory would let a user send 5 per window through each replica,
// twice the limit: "3 through instance 1, 3 through instance 2" catches exactly that.
// Run with `pnpm test:integration`.
import { randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  MESSAGE_NEW_EVENT,
  MessageResponse,
  RateLimitedAck,
  RateLimitedResponse,
  REACTION_CHANGED_EVENT,
  ThreadReplyResponse,
} from '@app/contracts';
import { bucketKey } from '../../src/core/rate-limit/rate-limit.store.js';
import { RATE_LIMIT_POLICIES } from '../../src/core/rate-limit/rate-limit.policies.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { PushService } from '../../src/modules/push/push.service.js';
import { recordEvents, withTimeout } from './support/events.js';
import {
  authorization,
  createChannel,
  deleteMessage,
  patchMessage,
  patchReply,
  postMessage,
  postReply,
} from './support/http.js';
import { useStand } from './support/stand.js';
import { WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const { apps } = stand;

const [BURST] = RATE_LIMIT_POLICIES['message.send'];

describe('message send limit across two instances', () => {
  it('refuses the sixth message in 5 s: 3 through instance 1, 3 through instance 2', async () => {
    const channelId = await createChannel(stand.prisma);
    const started = Date.now();
    const statuses: number[] = [];
    for (const app of [apps[0]!, apps[0]!, apps[0]!, apps[1]!, apps[1]!]) {
      statuses.push((await postMessage(app, channelId, `burst ${String(statuses.length)}`)).status);
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201]);

    const sixth = await postMessage(apps[1]!, channelId, 'one too many');
    // A fixed window opens at the first hit: past 5 s a 201 here would be a slow CI, not a bug.
    expect(Date.now() - started, 'the six sends took longer than the window').toBeLessThan(
      BURST.windowMs,
    );

    expect(sixth.status).toBe(429);
    const body = RateLimitedResponse.parse(await sixth.json());
    expect(body.code).toBe('request.rate_limited');
    expect(body.retryAfterMs).toBeLessThanOrEqual(BURST.windowMs);
    expect(sixth.headers.get('retry-after')).toBe(String(Math.ceil(body.retryAfterMs / 1000)));
    expect(await stand.prisma.message.count({ where: { channelId } })).toBe(5);
  });

  it('counts per user: another user still sends while the first is limited', async () => {
    const channelId = await createChannel(stand.prisma);
    for (let i = 0; i < BURST.limit; i += 1) {
      expect((await postMessage(apps[i % 2]!, channelId, `a ${String(i)}`)).status).toBe(201);
    }
    expect((await postMessage(apps[0]!, channelId, 'a refused')).status).toBe(429);

    const other = randomUUIDv7();
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    await stand.prisma.user.create({
      data: {
        id: other,
        name: 'it-rate-other',
        email: 'it-rate-other@users.invalid',
        passwordHash: '!',
        emailVerifiedAt: new Date(),
      },
    });
    await stand.prisma.workspaceMember.create({
      data: { userId: other, workspaceId: channel.workspaceId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { userId: other, projectId: channel.projectId!, role: 'MEMBER' },
    });
    const response = await postMessage(apps[1]!, channelId, 'b', randomUUIDv7(), other);
    expect(response.status).toBe(201);
  });

  it('a retry with the same clientMsgId after RATE_LIMITED creates the message once', async () => {
    const channelId = await createChannel(stand.prisma);
    for (let i = 0; i < BURST.limit; i += 1) {
      expect((await postMessage(apps[0]!, channelId, `fill ${String(i)}`)).status).toBe(201);
    }
    const key = randomUUIDv7();
    const refused = await postMessage(apps[1]!, channelId, 'later', key);
    expect(refused.status).toBe(429);
    expect(await stand.prisma.message.count({ where: { clientMsgId: key } })).toBe(0);

    await sleep(RateLimitedResponse.parse(await refused.json()).retryAfterMs + 50);
    const first = await postMessage(apps[0]!, channelId, 'later', key);
    const again = await postMessage(apps[1]!, channelId, 'later', key);

    expect([first.status, again.status]).toEqual([201, 201]);
    const stored = MessageResponse.parse(await first.json());
    expect(MessageResponse.parse(await again.json())).toEqual(stored);
    expect(await stand.prisma.message.count({ where: { clientMsgId: key } })).toBe(1);
  }, 20_000);
});

describe('message edit limit (UL-388)', () => {
  it('refuses the 31st edit of a minute, a reply included, and writes nothing for it', async () => {
    const [MINUTE] = RATE_LIMIT_POLICIES['message.edit'];
    const channelId = await createChannel(stand.prisma);
    const sent = MessageResponse.parse(await (await postMessage(apps[0]!, channelId, 'v1')).json());
    const answer = await postReply(apps[0]!, channelId, sent.id, 'reply');
    const reply = ThreadReplyResponse.parse(await answer.json());
    const started = Date.now();
    for (let version = 1; version < MINUTE.limit; version += 1) {
      const body = `v${String(version + 1)}`;
      const edited = await patchMessage(apps[version % 2]!, channelId, sent.id, body, version);
      expect(edited.status).toBe(200);
    }
    expect((await patchReply(apps[0]!, channelId, sent.id, reply.id, 'edited', 1)).status).toBe(
      200,
    );
    const events = await stand.prisma.outbox.count();

    const refused = await patchMessage(apps[1]!, channelId, sent.id, 'no more', MINUTE.limit);
    const refusedReply = await patchReply(apps[0]!, channelId, sent.id, reply.id, 'no more', 2);
    expect(Date.now() - started, 'the edits took longer than the window').toBeLessThan(
      MINUTE.windowMs,
    );

    expect([refused.status, refusedReply.status]).toEqual([429, 429]);
    expect(RateLimitedResponse.parse(await refused.json()).code).toBe('request.rate_limited');
    expect(await stand.prisma.outbox.count()).toBe(events);
    expect(await stand.prisma.message.count({ where: { channelId, body: 'no more' } })).toBe(0);
    // Sending is counted apart.
    expect((await postMessage(apps[0]!, channelId, 'still sent')).status).toBe(201);
  }, 60_000);
});

describe('retries under the limit', () => {
  it('answers a retry of a stored message while the user is over the limit', async () => {
    const channelId = await createChannel(stand.prisma);
    const key = randomUUIDv7();
    const first = await postMessage(apps[0]!, channelId, 'stored', key);
    expect(first.status).toBe(201);
    for (let i = 1; i < BURST.limit; i += 1) {
      expect((await postMessage(apps[i % 2]!, channelId, `more ${String(i)}`)).status).toBe(201);
    }
    expect((await postMessage(apps[0]!, channelId, 'new and refused')).status).toBe(429);

    // The answer to the first send was "lost": its retry still gets the stored message.
    const retry = await postMessage(apps[1]!, channelId, 'stored', key);

    expect(retry.status).toBe(201);
    expect(MessageResponse.parse(await retry.json())).toEqual(
      MessageResponse.parse(await first.json()),
    );
  });
});

describe('socket event limit across two instances', () => {
  // `typing` has no handler yet (UL-240), so an allowed event gets no answer. A refused one is
  // dropped before any handler; the ack that the test attaches only makes the refusal visible.
  it('refuses a second typing in 2 s on the other instance with the REST body in the ack', async () => {
    const one = await stand.connect(apps[0]!, 'A');
    const two = await stand.connect(apps[1]!, 'B');

    one.emit('typing', { channelId: randomUUIDv7() });
    const key = bucketKey({ scope: 'user:typing:2000', subject: DEFAULT_AUTHOR_ID });
    await expect.poll(() => stand.redis.get(key), WAIT).toBe('1');

    const ack: unknown = await withTimeout(
      two.emitWithAck('typing', { channelId: randomUUIDv7() }),
      'the ack of the refused typing',
    );

    const { error } = RateLimitedAck.parse(ack);
    expect(error.statusCode).toBe(429);
    expect(error.retryAfterMs).toBeLessThanOrEqual(2_000);
  });
});

/** Any other route of the api, as `userId`. */
async function call(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  return fetch(`${await app.getUrl()}/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** A member of the channel's workspace and project. */
async function addMember(channelId: string): Promise<string> {
  const userId = randomUUIDv7();
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  await stand.prisma.user.create({
    data: {
      id: userId,
      name: 'it-rate-member',
      email: `it-rate-${userId}@users.invalid`,
      passwordHash: '!',
      emailVerifiedAt: new Date(),
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { userId, workspaceId: channel.workspaceId, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.create({
    data: { userId, projectId: channel.projectId!, role: 'MEMBER' },
  });
  return userId;
}

describe('limit on deletes, reactions and pins (UL-920)', () => {
  const [FIVE_SECONDS] = RATE_LIMIT_POLICIES['message.change'];

  async function feed() {
    const channelId = await createChannel(stand.prisma);
    const send = async (body: string) =>
      MessageResponse.parse(await (await postMessage(apps[0]!, channelId, body)).json());
    const [first, second] = [await send('first'), await send('second')];
    const react = (index: number, messageId: string, emoji: string, userId?: string) =>
      call(
        apps[index % 2]!,
        'PUT',
        `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`,
        undefined,
        userId,
      );
    return { channelId, send, first, second, react };
  }

  it('refuses the 21st reaction in 5 s across instances: nothing stored, nothing sent', async () => {
    const { channelId, send, first, react } = await feed();
    const reader = await stand.connect(apps[1]!, 'rate-reader');
    const reactions = recordEvents(reader, REACTION_CHANGED_EVENT);
    const messages = recordEvents(reader, MESSAGE_NEW_EVENT);
    const started = Date.now();
    // Only the first of these changes anything; each of them counts.
    for (let i = 0; i < FIVE_SECONDS.limit; i += 1) {
      expect((await react(i, first.id, '👍')).status).toBe(200);
    }
    const refused = await react(0, first.id, '🎉');
    expect(Date.now() - started, 'the calls took longer than the window').toBeLessThan(
      FIVE_SECONDS.windowMs,
    );
    expect(refused.status).toBe(429);
    const body = RateLimitedResponse.parse(await refused.json());
    expect(refused.headers.get('retry-after')).toBe(String(Math.ceil(body.retryAfterMs / 1000)));
    expect(await stand.prisma.reaction.count({ where: { messageId: first.id } })).toBe(1);

    // Whatever the refused request had published would be here before this later message.
    await send('after');
    await messages.waitForCount(1);
    expect(reactions.events).toHaveLength(1);
    expect((await postMessage(apps[0]!, channelId, 'still sends')).status).toBe(201);
  }, 20_000);

  it('is one budget for deletes, reactions and pins, apart from edits and from other people', async () => {
    const { channelId, first, second, react } = await feed();
    const other = await addMember(channelId);
    const pinPath = `/channels/${channelId}/pins/${first.id}`;
    const started = Date.now();
    for (let i = 0; i < FIVE_SECONDS.limit - 2; i += 1) {
      expect((await react(i, first.id, '👍')).status).toBe(200);
    }
    expect((await call(apps[0]!, 'PUT', pinPath)).status).toBe(200);
    expect((await deleteMessage(apps[1]!, channelId, second.id)).status).toBe(200);

    const unpin = await call(apps[1]!, 'DELETE', pinPath);
    const remove = await deleteMessage(apps[0]!, channelId, first.id);
    expect(Date.now() - started, 'the calls took longer than the window').toBeLessThan(
      FIVE_SECONDS.windowMs,
    );
    expect([unpin.status, remove.status]).toEqual([429, 429]);
    expect(await stand.prisma.pin.count({ where: { messageId: first.id } })).toBe(1);
    expect(await stand.prisma.message.count({ where: { id: first.id, deletedAt: null } })).toBe(1);

    expect((await patchMessage(apps[0]!, channelId, first.id, 'edited', 1)).status).toBe(200);
    expect((await react(0, first.id, '👍', other)).status).toBe(200);
  }, 20_000);
});

describe('a retried create under a spent limit (UL-920)', () => {
  it('answers a stored group and a stored scheduled message, and refuses new ones', async () => {
    const channelId = await createChannel(stand.prisma);
    const userIds = [await addMember(channelId), await addMember(channelId)];
    const { workspace, project } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
      include: { workspace: true, project: true },
    });
    // A project admin may create channels, which spend the same budget as groups.
    await stand.prisma.projectMember.updateMany({
      where: { userId: DEFAULT_AUTHOR_ID, projectId: project!.id },
      data: { role: 'ADMIN' },
    });
    const group = { userIds, clientRequestId: randomUUIDv7() };
    const groups = `/workspaces/${workspace.slug}/group-conversations`;
    const created = await call(apps[0]!, 'POST', groups, group);
    expect(created.status).toBe(201);
    const [TEN_MINUTES] = RATE_LIMIT_POLICIES.create;
    const channels = `/workspaces/${workspace.slug}/projects/${project!.key}/channels`;
    for (let i = 1; i < TEN_MINUTES.limit; i += 1) {
      const body = { type: 'PUBLIC', name: `limit-${String(i)}`, description: '' };
      expect((await call(apps[i % 2]!, 'POST', channels, body)).status).toBe(201);
    }
    const count = () => stand.prisma.channel.count({ where: { workspaceId: workspace.id } });
    const before = await count();
    const fresh = { userIds, clientRequestId: randomUUIDv7() };
    expect((await call(apps[1]!, 'POST', groups, fresh)).status).toBe(429);
    const again = await call(apps[1]!, 'POST', groups, group);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await created.json());
    expect(await count()).toBe(before);

    const path = `/channels/${channelId}/scheduled-messages`;
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
    const scheduled = () => ({ clientMsgId: randomUUIDv7(), body: 'later', sendAt: inAnHour });
    const stored = scheduled();
    const [MINUTE] = RATE_LIMIT_POLICIES.schedule;
    expect((await call(apps[0]!, 'POST', path, stored)).status).toBe(201);
    for (let i = 1; i < MINUTE.limit; i += 1) {
      expect((await call(apps[i % 2]!, 'POST', path, scheduled())).status).toBe(201);
    }
    expect((await call(apps[1]!, 'POST', path, scheduled())).status).toBe(429);
    expect((await call(apps[1]!, 'POST', path, stored)).status).toBe(201);
    // How the web asks what became of a lost answer (UL-1039): a time in the past, never counted.
    const asked = { ...scheduled(), sendAt: new Date(0).toISOString() };
    expect((await call(apps[0]!, 'POST', path, asked)).status).toBe(400);
    expect(await stand.prisma.scheduledMessage.count()).toBe(MINUTE.limit);
  }, 60_000);
});

describe('test push limit (UL-920)', () => {
  it('refuses the sixth in a minute without reaching the sender', async () => {
    const sends = apps.map((app) =>
      vi.spyOn(app.get(PushService), 'sendTest').mockResolvedValue({ sent: 0, removed: 0 }),
    );
    const [MINUTE] = RATE_LIMIT_POLICIES['push.test'];
    for (let i = 0; i < MINUTE.limit; i += 1) {
      expect((await call(apps[i % 2]!, 'POST', '/push/test')).status).toBe(200);
    }
    expect((await call(apps[1]!, 'POST', '/push/test')).status).toBe(429);
    expect(sends.reduce((sum, send) => sum + send.mock.calls.length, 0)).toBe(MINUTE.limit);
    for (const send of sends) send.mockRestore();
  });
});

describe('limit on new workspaces (UL-920)', () => {
  it('spends it on free slugs only, and still bounds the attempts', async () => {
    const userId = await addMember(await createChannel(stand.prisma));
    const [HOUR] = RATE_LIMIT_POLICIES['workspace.create'];
    const [TEN_MINUTES] = RATE_LIMIT_POLICIES.create;
    const taken = `taken-${randomUUIDv7().slice(-12)}`;
    await stand.prisma.workspace.create({ data: { name: 'Taken', slug: taken } });
    let attempts = 0;
    const attempt = async (slug: string) => {
      attempts += 1;
      const body = { name: 'New team', slug };
      return (await call(apps[attempts % 2]!, 'POST', '/workspaces', body, userId)).status;
    };

    for (let i = 0; i < HOUR.limit + 2; i += 1) expect(await attempt(taken)).toBe(409);
    expect(await attempt('Not a slug')).toBe(400);
    for (let i = 0; i < HOUR.limit; i += 1) {
      expect(await attempt(`${taken}-${String(i)}`)).toBe(201);
    }
    expect(await attempt(`${taken}-more`)).toBe(429);
    expect(await stand.prisma.workspace.count({ where: { slug: `${taken}-more` } })).toBe(0);
    while (attempts < TEN_MINUTES.limit) expect(await attempt(taken)).toBe(409);
    expect(await attempt(taken)).toBe(429);
  }, 60_000);
});
